import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/expenses",
});

const testing = await import("@testing-library/react");
const query = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-queries");
const { ExpenseRow } = await import("./expense-row");

const VIEWER = "viewer-1";

afterEach(async () => {
  await testing.act(async () => {
    testing.cleanup();
  });
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

type RowState = {
  role: "admin" | "member" | "intern";
  recordedBy: string | null;
  status: "draft" | "approved";
};

const offeredActions = async ({ role, recordedBy, status }: RowState) => {
  const client = new query.QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(rootKeys.role, role);
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { id: VIEWER } }),
  });
  const expensesRoute = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () => (
      <ExpenseRow
        expense={{
          id: "expense-1",
          dateIncurred: "2026-10-08",
          amount: 4500,
          currency: "CZK",
          category: "filing_fee",
          description: "Court fee",
          billable: true,
          markup: 0,
          status,
          userId: recordedBy,
          userName: null,
        }}
        matterName="Lease"
        onDelete={() => undefined}
        onEdit={() => undefined}
      />
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([expensesRoute])]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  testing.render(
    <query.QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <router.RouterProvider router={appRouter} />
        </FormattingProvider>
      </IntlProvider>
    </query.QueryClientProvider>,
  );
  await testing.screen.findByText("Court fee");
  return testing.screen
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label"));
};

const { edit, delete: remove } = messages.common;

describe("the actions an expense row offers", () => {
  for (const { name, state, actions } of [
    {
      name: "whoever recorded a draft edits and deletes it",
      state: { role: "member", recordedBy: VIEWER, status: "draft" },
      actions: [edit, remove],
    },
    {
      name: "an approver edits and deletes a colleague's draft",
      state: { role: "admin", recordedBy: "colleague-1", status: "draft" },
      actions: [edit, remove],
    },
    {
      name: "another member only edits a colleague's draft",
      state: { role: "member", recordedBy: "colleague-1", status: "draft" },
      actions: [edit],
    },
    {
      name: "a member only edits a draft without a recorder",
      state: { role: "member", recordedBy: null, status: "draft" },
      actions: [edit],
    },
    {
      name: "an approver deletes a draft without a recorder",
      state: { role: "admin", recordedBy: null, status: "draft" },
      actions: [edit, remove],
    },
    {
      name: "a role that cannot delete expenses only edits its own draft",
      state: { role: "intern", recordedBy: VIEWER, status: "draft" },
      actions: [edit],
    },
    {
      name: "an approved expense offers neither",
      state: { role: "member", recordedBy: VIEWER, status: "approved" },
      actions: [],
    },
  ] satisfies { name: string; state: RowState; actions: string[] }[]) {
    test(name, async () => {
      expect(await offeredActions(state)).toEqual(actions);
    });
  }
});
