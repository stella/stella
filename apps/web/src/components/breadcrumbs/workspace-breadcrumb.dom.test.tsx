import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
const originalUrl = import.meta.env["VITE_API_URL"];
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const FIRST = "matter-one";
const SECOND = "matter-two";
let sent: unknown[] = [];
let answer = Promise.withResolvers<Response>();
// Only the first matter's write is answered, by the test.
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (
      request.method === "POST" &&
      new URL(request.url).pathname === `/v1/workspaces/${FIRST}`
    ) {
      sent.push(await request.json());
      return await answer.promise;
    }
    return Response.json({ message: "No session" }, { status: 401 });
  },
  { preconnect: () => undefined },
);

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { workspacesKeys } = await import("@/lib/workspaces/queries");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { WorkspaceBreadcrumb } = await import("./workspace-breadcrumb");

const user = {
  activeOrganizationId: "organization",
  id: "user",
  email: "member@example.test",
  name: "Member",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

afterEach(() => {
  cleanup();
  mock.restore();
  sent = [];
  answer = Promise.withResolvers<Response>();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) {
    Reflect.deleteProperty(import.meta.env, "VITE_API_URL");
  } else {
    Object.assign(import.meta.env, { VITE_API_URL: originalUrl });
  }
  await unregisterDomEnvironment();
});

const matter = (id: string, name: string, reference: string) => ({
  client: null,
  color: null,
  id,
  name,
  reference,
  stampedVersionCount: 0,
  status: "active",
});

const Breadcrumb = () => {
  const workspaceId = router.useParams({
    strict: false,
    select: (params) => params.workspaceId,
  });
  return workspaceId === undefined ? null : (
    <WorkspaceBreadcrumb workspaceId={workspaceId} />
  );
};

/** Sends a new reference for the first matter; its answer is still to come. */
const sendReference = async () => {
  const notices = spyOn(stellaToast, "add").mockReturnValue("notice");
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  client.setQueryData(
    workspacesKeys.byId(FIRST),
    matter(FIRST, "Lease", "L-1"),
  );
  client.setQueryData(
    workspacesKeys.byId(SECOND),
    matter(SECOND, "Merger", "M-2"),
  );
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    { ...citationCheckSettings("hidden"), matterNumberingEnabled: true },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  // The number is edited on the matter's own route, found by its id.
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
  });
  const matterRoute = router.createRoute({
    component: Breadcrumb,
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId/",
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${FIRST}`],
    }),
    isServer: false,
    routeTree: root.addChildren([protectedRoute.addChildren([matterRoute])]),
  });
  await appRouter.load();
  const view = render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TooltipProvider>
            <router.RouterProvider router={appRouter} />
          </TooltipProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(await view.findByText("L-1"));
  const field = view.getByRole("textbox", {
    name: messages.workspaces.reference,
  });
  fireEvent.change(field, { target: { value: "L-2" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(sent).toEqual([{ reference: "L-2" }]));
  const refuse = async () => {
    answer.resolve(Response.json({ message: "Taken" }, { status: 409 }));
    await waitFor(() => expect(client.isMutating()).toBe(0));
  };
  return { appRouter, notices, refuse, view };
};

test("a reference another matter holds is said in the field alone", async () => {
  const { notices, refuse, view } = await sendReference();
  await refuse();
  await waitFor(() =>
    expect(
      view.getAllByText(messages.workspaces.referenceTaken).length,
    ).toBeGreaterThan(0),
  );
  expect(view.getByDisplayValue("L-2")).toBeTruthy();
  expect(notices).not.toHaveBeenCalled();
});

test("a reference refused after the matter was left is a notice, not the next matter's edit", async () => {
  const { appRouter, notices, refuse, view } = await sendReference();
  await act(async () => {
    await appRouter.navigate({ href: `/workspaces/${SECOND}` });
  });
  await view.findByText("M-2");
  await refuse();
  await waitFor(() => expect(notices).toHaveBeenCalledTimes(1));
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.getByText("M-2")).toBeTruthy();
});
