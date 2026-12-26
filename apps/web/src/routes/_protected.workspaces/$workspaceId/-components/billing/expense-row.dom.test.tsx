import type * as React from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/expenses",
});

const testing = await import("@testing-library/react");
const query = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-query-options");
const { useDeleteExpense } =
  await import("@/lib/workspaces/mutations/expenses");
const { ExpenseRow } = await import("./expense-row");

const VIEWER = "viewer-1";
const OPENED_AT = "2026-10-08T10:00:00.000Z";
const WORKSPACE = "00000000-0000-7000-8000-00000000f002";
const originalFetch = globalThis.fetch;

afterEach(async () => {
  await testing.act(async () => {
    testing.cleanup();
  });
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

type RowState = {
  role: "admin" | "member" | "intern";
  recordedBy: string | null;
  status: "draft" | "approved";
};

type RowProps = React.ComponentProps<typeof ExpenseRow>;

const Row = ({ expense }: Pick<RowProps, "expense">) => {
  const deleteExpense = useDeleteExpense();
  return (
    <ExpenseRow
      expense={expense}
      matterName="Lease"
      onDelete={async (seen) =>
        await deleteExpense.mutateAsync({ workspaceId: WORKSPACE, seen })
      }
      onEdit={() => undefined}
    />
  );
};

const mountRow = async ({ role, recordedBy, status }: RowState) => {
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
      <Row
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
          updatedAt: OPENED_AT,
        }}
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
};

const offeredActions = async (state: RowState) => {
  await mountRow(state);
  return testing.screen
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label"));
};

const { edit } = messages.common;
const remove = messages.billing.expenses.deleteExpense;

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

const { act, fireEvent, screen, waitFor, within } = testing;

const openConfirmation = async () => {
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.billing.expenses.deleteExpense,
      }),
    );
  });
  return within(
    await screen.findByRole("alertdialog", {
      name: 'Delete "Court fee"?',
    }),
  );
};

test("an expense is deleted once, after its confirmation, and a refusal stays visible", async () => {
  const deletes: string[] = [];
  let refuse = true;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "DELETE") {
        return Response.json(null);
      }
      deletes.push(`${new URL(request.url).pathname} ${await request.text()}`);
      return refuse
        ? Response.json({ message: "Refused" }, { status: 409 })
        : Response.json({});
    },
    { preconnect: () => undefined },
  );
  await mountRow({ role: "member", recordedBy: VIEWER, status: "draft" });

  const cancelled = await openConfirmation();
  await act(async () => {
    fireEvent.click(
      cancelled.getByRole("button", { name: messages.common.cancel }),
    );
  });
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(deletes).toEqual([]);

  const dialog = await openConfirmation();
  const confirm = dialog.getByRole("button", {
    name: messages.billing.expenses.deleteExpense,
  });
  await act(async () => {
    fireEvent.click(confirm);
  });
  await dialog.findByRole("alert");
  expect(deletes).toHaveLength(1);
  expect(JSON.parse(deletes[0]?.split(" ")[1] ?? "")).toEqual({
    id: "expense-1",
    expectedUpdatedAt: OPENED_AT,
    expectedStatus: "draft",
  });

  refuse = false;
  await act(async () => {
    fireEvent.click(confirm);
  });
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(deletes).toHaveLength(2);
});

test("an expense approved meanwhile is not deleted, and the question about it closes", async () => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json(
        { code: "version_conflict", message: "Changed" },
        { status: 409 },
      ),
    { preconnect: () => undefined },
  );
  await mountRow({ role: "member", recordedBy: VIEWER, status: "draft" });
  const dialog = await openConfirmation();
  const toasts = spyOn(stellaToast, "add");
  try {
    await act(async () => {
      fireEvent.click(
        dialog.getByRole("button", {
          name: messages.billing.expenses.deleteExpense,
        }),
      );
    });
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );
    expect(toasts.mock.calls).toMatchObject([
      [{ title: messages.billing.quickEntry.changed }],
    ]);
  } finally {
    toasts.mockRestore();
  }
});
