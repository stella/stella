import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ViewLayout, WorkspaceView } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const { EMPTY_AVT_LAYOUT } = await import("@/lib/workspaces/view-layout");
const { ViewSwitcher } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/view/view-switcher");

const originalFetch = globalThis.fetch;
// happy-dom's drag events carry no pointer position; a browser's are mouse
// events.
Reflect.set(window, "DragEvent", MouseEvent);
// happy-dom lays nothing out. The row has room for every tab, and each tab is
// 100px wide from 0, so x = 90 is in its right half.
const originalRect = HTMLElement.prototype.getBoundingClientRect;
HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(
  this: HTMLElement,
) {
  const isRow =
    this.parentElement?.dataset["slot"] === "workspace-view-switcher";
  return new DOMRect(0, 0, isRow ? 1000 : 100, 32);
};
const RIGHT_HALF = { clientX: 90, clientY: 16 };
const client = new QueryClient({
  defaultOptions: { queries: { enabled: false }, mutations: { retry: false } },
});

afterEach(() => {
  cleanup();
  client.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  await unregisterDomEnvironment();
});

const USER = {
  activeOrganizationId: "organization-1",
  email: "member@stella.test",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const WORKSPACE_ID = "00000000-0000-4000-8000-000000000071";
const FILINGS = "00000000-0000-4000-8000-000000000072";
const VERIFICATION = "00000000-0000-4000-8000-000000000073";
const HEARINGS = "00000000-0000-4000-8000-000000000074";

const TABLE_LAYOUT: ViewLayout = {
  version: 1,
  type: "table",
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  columnOrder: [],
  columnPinning: [],
};
const view = (
  id: string,
  name: string,
  position: number,
  layout: ViewLayout = TABLE_LAYOUT,
): WorkspaceView => ({
  version: 1,
  id,
  name,
  position,
  createdAt: "2026-10-01T00:00:00Z",
  layout,
});

const nextFrame = async () => {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
};

test("dragging a view saves the new order of every view, with the ones the switcher hides last", async () => {
  const saved: { body: unknown; path: string }[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      saved.push({
        body: await request.json(),
        path: new URL(request.url).pathname,
      });
      return Response.json({ success: true });
    },
    { preconnect: originalFetch.preconnect },
  );
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(viewsOptions(WORKSPACE_ID).queryKey, [
    view(FILINGS, "Filings", 0),
    view(VERIFICATION, "Verification", 1, EMPTY_AVT_LAYOUT),
    view(HEARINGS, "Hearings", 2),
  ]);
  const root = createRootRoute();
  const member = createRoute({
    beforeLoad: () => ({ user: USER }),
    getParentRoute: () => root,
    id: "_protected",
  });
  const matter = createRoute({
    component: () => (
      <ViewSwitcher
        activeViewId={FILINGS}
        onViewChange={() => undefined}
        workspaceId={WORKSPACE_ID}
      />
    ),
    getParentRoute: () => member,
    path: "/",
  });
  const router = createRouter({
    history: createMemoryHistory(),
    isServer: false,
    routeTree: root.addChildren([member.addChildren([matter])]),
  });
  await router.load();
  const switcher = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider user={USER}>
          <RouterProvider router={router} />
        </AuthenticatedUserProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  await switcher.findByRole("tab", { name: "Filings" });
  expect(switcher.queryByRole("tab", { name: "Verification" })).toBeNull();

  const source = switcher
    .getByRole("tab", { name: "Filings" })
    .closest('[draggable="true"]');
  if (source === null) {
    throw new TypeError("The view's tab is not draggable");
  }
  const target = switcher.getByRole("tab", { name: "Hearings" });
  const at = { ...RIGHT_HALF, dataTransfer: new DataTransfer() };
  await act(async () => {
    fireEvent.dragStart(source, at);
    await nextFrame();
    fireEvent.dragEnter(target, at);
    fireEvent.dragOver(target, at);
    await nextFrame();
    fireEvent.drop(target, at);
    fireEvent.dragEnd(source, at);
  });

  await waitFor(() =>
    expect(saved).toEqual([
      {
        body: {
          expectedOrder: [FILINGS, VERIFICATION, HEARINGS].join(","),
          viewIds: [HEARINGS, FILINGS, VERIFICATION],
        },
        path: `/v1/views/${WORKSPACE_ID}/reorder`,
      },
    ]),
  );
});
