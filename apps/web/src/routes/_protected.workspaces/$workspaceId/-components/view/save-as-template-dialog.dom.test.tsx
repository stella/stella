import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { useState } = await import("react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
await import("@/i18n/i18n-store");
const { createAppQueryClient } = await import("@/lib/react-query");
const { SaveAsTemplateDialog } = await import("./save-as-template-dialog");

const WORKSPACE = "019086ce-4321-7000-8000-000000000001";

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const NAME_TOO_LONG = () =>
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

const Page = () => {
  const [open, setOpen] = useState(true);
  return (
    <SaveAsTemplateDialog
      defaultName="Review"
      layout={{
        version: 1,
        type: "table",
        filters: [],
        sorts: [],
        hiddenProperties: [],
        calculations: [],
        columnOrder: [],
        columnPinning: [],
      }}
      onOpenChange={setOpen}
      open={open}
      workspaceId={WORKSPACE}
    />
  );
};

/** Presses Save in the open dialog, with the answer the server gives. */
const saveWith = async (answer: () => Response | Promise<Response>) => {
  const notice = spyOn(stellaToast, "add").mockReturnValue("notice");
  let asked = 0;
  globalThis.fetch = Object.assign(
    async () => {
      asked += 1;
      return await answer();
    },
    { preconnect: originalFetch.preconnect },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const signedIn = router.createRoute({
    getParentRoute: () => root,
    id: "/_protected",
    beforeLoad: () => ({
      user: { id: "member", activeOrganizationId: "organization" },
    }),
    component: router.Outlet,
  });
  const page = router.createRoute({
    getParentRoute: () => signedIn,
    path: "/",
    component: Page,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([signedIn.addChildren([page])]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  render(
    <QueryClientProvider client={createAppQueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <router.RouterProvider router={appRouter} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  const input = await screen.findByPlaceholderText(
    messages.workspaces.views.templates.namePlaceholder,
  );
  await act(async () => {
    fireEvent.submit(input.closest("form") ?? input);
  });
  await waitFor(() => expect(asked).toBe(1));
  return notice;
};

test("a save that fails is told once, with what was not saved", async () => {
  const notice = await saveWith(() => {
    throw new TypeError("Reply lost");
  });
  await waitFor(() => expect(notice).toHaveBeenCalled());
  expect(notice.mock.calls.map(([toast]) => toast.title)).toEqual([
    messages.errors.failedToSaveTemplate,
  ]);
});

test("a verdict on the name stands under the name alone", async () => {
  const notice = await saveWith(NAME_TOO_LONG);
  await screen.findByText(new RegExp(String(DEFAULT_VARCHAR_MAX_LENGTH), "u"));
  expect(notice).not.toHaveBeenCalled();
});

test("a verdict on the name reaches a person who closed the dialog", async () => {
  const answer = Promise.withResolvers<Response>();
  const notice = await saveWith(async () => await answer.promise);
  fireEvent.click(screen.getByRole("button", { name: messages.common.cancel }));
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  await act(async () => answer.resolve(NAME_TOO_LONG()));
  await waitFor(() => expect(notice).toHaveBeenCalled());
  expect(notice.mock.calls.map(([toast]) => toast.title)).toEqual([
    messages.errors.failedToSaveTemplate,
  ]);
});
