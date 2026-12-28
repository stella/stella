import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { ViewLayout } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { useState } = await import("react");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { SaveAsTemplateDialog } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/view/save-as-template-dialog");
const messages = (await import("@/i18n/langs/en.json")).default;

const originalFetch = globalThis.fetch;
const workspaceId = "00000000-0000-4000-8000-000000000061";
const user = {
  activeOrganizationId: "view-org",
  id: "view-user",
  email: "reviewer@example.test",
  image: null,
  name: "Reviewer",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const layout = {
  version: 1,
  type: "table",
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  columnOrder: [],
  columnPinning: [],
} satisfies ViewLayout;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  mock.restore();
});
afterAll(unregisterDomEnvironment);

const PresetDialog = () => {
  const [open, setOpen] = useState(true);
  return (
    <SaveAsTemplateDialog
      defaultName="Contract board"
      layout={layout}
      onOpenChange={setOpen}
      open={open}
      workspaceId={workspaceId}
    />
  );
};

const nameTooLong = () =>
  Response.json(
    {
      message: "Invalid request",
      code: "validation",
      issues: [
        {
          field: "name",
          constraint: "maxLength",
          limit: DEFAULT_VARCHAR_MAX_LENGTH,
        },
      ],
    },
    { status: 422 },
  );
const NAME_TOO_LONG = messages.errors.apiCodes.validationTooLong.replace(
  "{limit, number}",
  () => String(DEFAULT_VARCHAR_MAX_LENGTH),
);

/** Saves a preset in the real dialog and returns the notices it showed. */
const saveRefused = async (
  answer: () => Response,
  dialog: "stays" | "closes" = "stays",
) => {
  const { promise: answerable, resolve: letAnswer } =
    Promise.withResolvers<null>();
  const toasts = spyOn(stellaToast, "add").mockReturnValue("notice");
  let answered = 0;
  globalThis.fetch = Object.assign(
    async () => {
      answered += 1;
      await answerable;
      return answer();
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/views",
    component: PresetDialog,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({ initialEntries: ["/views"] }),
    isServer: false,
  });
  await appRouter.load();
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider user={user}>
          <router.RouterProvider router={appRouter} />
        </AuthenticatedUserProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  const save = await view.findByRole("button", {
    name: messages.workspaces.views.templates.save,
  });
  fireEvent.click(save);
  // The button is free again once the refusal was handled.
  await waitFor(() => expect(answered).toBe(1));
  if (dialog === "closes") {
    fireEvent.click(view.getByRole("button", { name: messages.common.cancel }));
    await waitFor(() => expect(view.queryAllByRole("dialog").length).toBe(0));
  }
  letAnswer(null);
  await waitFor(() => expect(client.isMutating()).toBe(0));
  if (dialog === "stays") {
    await waitFor(() => expect(isDisabledControl(save)).toBe(false));
  }
  client.clear();
  return { notices: toasts.mock.calls, view };
};

test("a preset that was not saved says so once", async () => {
  const { notices } = await saveRefused(() =>
    Response.json({ message: "Internal error" }, { status: 500 }),
  );
  expect(notices).toMatchObject([
    [{ title: messages.errors.failedToSaveTemplate }],
  ]);
});

test("a refused preset name is said under the name alone", async () => {
  const { notices, view } = await saveRefused(nameTooLong);
  expect(notices).toEqual([]);
  expect(view.getByText(NAME_TOO_LONG)).toBeTruthy();
});

test("a preset name refused after its dialog closed is a notice", async () => {
  const { notices } = await saveRefused(nameTooLong, "closes");
  expect(notices).toMatchObject([[{ title: NAME_TOO_LONG }]]);
});
