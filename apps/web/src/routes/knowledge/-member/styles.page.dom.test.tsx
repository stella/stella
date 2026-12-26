import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { PROFESSIONAL_USE_STATUS } from "@stll/api-contract/professional-use";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge/styles" });
const originalFetch = globalThis.fetch;
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { roleOptions } = await import("@/lib/auth-queries");
const { StyleSetsPage } = await import("./styles.page");

afterEach(() => {
  cleanup();
  mock.restore();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const user = {
  activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
  email: MEMBER_SESSION.user.email,
  id: MEMBER_SESSION.user.id,
  image: null,
  name: MEMBER_SESSION.user.name,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const STYLE = {
  id: "019a0000-0000-7000-8000-000000000003",
  name: "House",
  fileName: "House.docx",
  sizeBytes: 1,
  createdAt: "2026-03-16T08:30:00.000Z",
  updatedAt: "2026-03-16T08:30:00.000Z",
};

const mountPage = async () => {
  let stored = [STYLE];
  let missing = { code: "style_set_not_found", message: "Not found" };
  const writes: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      if (path.endsWith("/professional-use")) {
        return Response.json({ status: PROFESSIONAL_USE_STATUS.accepted });
      }
      if (request.method === "GET") {
        return Response.json(
          path === "/v1/style-sets"
            ? { items: stored, nextCursor: null }
            : {
                configured: false,
                designs: [],
                letterheads: [],
                revision: "initial",
              },
        );
      }
      writes.push(`${request.method} ${path}`);
      if (stored.length === 0) {
        return Response.json(missing, { status: 404 });
      }
      stored = [];
      throw new TypeError("Failed to fetch");
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(roleOptions.queryKey, "owner");
  const toast = spyOn(stellaToast, "add").mockReturnValue("styles-toast");
  const app = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: ["/knowledge/styles"],
    }),
    isServer: false,
    routeTree: router.createRootRoute({ component: StyleSetsPage }),
  });
  await app.load();
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <TooltipProvider>
              <router.RouterProvider router={app} />
            </TooltipProvider>
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return {
    writes,
    toast,
    /** Later answers are the not-found of a feature the person cannot use. */
    loseAccess: () => {
      missing = { code: "not_found", message: "Not found" };
    },
  };
};

const openDelete = async () => {
  await screen.findByText(STYLE.name);
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.delete }),
  );
  const dialog = within(await screen.findByRole("alertdialog"));
  fireEvent.change(dialog.getByRole("textbox"), {
    target: { value: STYLE.name },
  });
  return () =>
    fireEvent.click(
      dialog.getByRole("button", { name: messages.common.delete }),
    );
};

const refusal = async () => {
  const dialog = within(await screen.findByRole("alertdialog"));
  return (await dialog.findByRole("alert")).textContent;
};

test("deleting a style set again after a lost answer closes the dialog", async () => {
  const { writes, toast } = await mountPage();
  const confirm = await openDelete();
  confirm();
  await refusal();
  confirm();
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(writes).toHaveLength(2);
  expect(toast).not.toHaveBeenCalled();
  expect(screen.queryByText(STYLE.name)).toBeNull();
});

test("a delete refused for lost access stays open and says so", async () => {
  const { toast, loseAccess } = await mountPage();
  const confirm = await openDelete();
  confirm();
  const lost = await refusal();
  loseAccess();
  confirm();
  await waitFor(async () => expect(await refusal()).not.toBe(lost));
  expect(toast).not.toHaveBeenCalled();
});
