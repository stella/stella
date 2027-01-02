import * as React from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/expenses",
});

const testing = await import("@testing-library/react");
const query = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { DialogProvider } = await import("@stll/ui/dialog-context");
const { stellaToast } = await import("@stll/ui/toast");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-query-options");
const { useDeleteExpense } =
  await import("@/lib/workspaces/mutations/expenses");
const { EntryDay } = await import("@/components/billing/entry-row");
const { ExpenseRow } = await import("./expense-row");

const dialogLabels = {
  close: messages.common.close,
  unsavedChanges: messages.common.unsavedChanges,
  unsavedChangesClose: messages.common.unsavedChanges,
};
const VIEWER = "viewer-1";
const WORKSPACE = "00000000-0000-7000-8000-00000000f002";
const SEEN_AT = "2026-10-08T10:00:00.000Z";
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
      onDelete={async (seen) =>
        await deleteExpense.mutateAsync({ workspaceId: WORKSPACE, seen })
      }
      onEdit={() => undefined}
      workItem="Harbour dispute"
    />
  );
};

const expenseOf = ({
  recordedBy,
  status,
}: Omit<RowState, "role">): RowProps["expense"] => ({
  id: "expense-1",
  amount: 4500,
  currency: "CZK",
  category: "filing_fee",
  description: "Court fee",
  billable: true,
  status,
  userId: recordedBy,
  userName: null,
  updatedAt: SEEN_AT,
});

const mountPage = async (
  role: RowState["role"],
  component: () => React.ReactNode,
) => {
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
    component,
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
          <DialogProvider labels={dialogLabels}>
            <router.RouterProvider router={appRouter} />
          </DialogProvider>
        </FormattingProvider>
      </IntlProvider>
    </query.QueryClientProvider>,
  );
  await testing.screen.findByText("Court fee");
};

const mountRow = async ({ role, ...state }: RowState) =>
  await mountPage(role, () => <Row expense={expenseOf(state)} />);

const openMenu = async () => {
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("button", { name: "Actions: Court fee" }),
    );
  });
  return await testing.screen.findByRole("menu");
};

const offeredActions = async (state: RowState) => {
  await mountRow(state);
  if (testing.screen.queryByRole("button") === null) {
    return [];
  }
  return testing
    .within(await openMenu())
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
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
  const menu = within(await openMenu());
  await act(async () => {
    fireEvent.click(
      menu.getByRole("menuitem", {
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
  expect(deletes[0]).toContain("expense-1");

  refuse = false;
  await act(async () => {
    fireEvent.click(confirm);
  });
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(deletes).toHaveLength(2);
});

test("a draft that changed since is not deleted, and the question about it closes", async () => {
  const deletes: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "DELETE") {
        return Response.json(null);
      }
      deletes.push(await request.json());
      return Response.json(
        { code: "version_conflict", message: "Changed" },
        { status: 409 },
      );
    },
    { preconnect: () => undefined },
  );
  await mountRow({ role: "member", recordedBy: VIEWER, status: "draft" });
  const dialog = await openConfirmation();
  const toasts = spyOn(stellaToast, "add");
  try {
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: remove }));
    });
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );
    expect(deletes).toEqual([
      { id: "expense-1", expectedUpdatedAt: SEEN_AT, expectedStatus: "draft" },
    ]);
    expect(toasts.mock.calls).toMatchObject([
      [{ title: messages.billing.quickEntry.changed }],
    ]);
  } finally {
    toasts.mockRestore();
  }
});

test("the focus moves to the next expense, then to the day, as the list loses them", async () => {
  const draft = expenseOf({ recordedBy: VIEWER, status: "draft" });
  let readAgain: () => void = () => undefined;
  const Expenses = () => {
    const [stored, setStored] = React.useState([
      draft,
      { ...draft, id: "expense-2", description: "Train" },
    ]);
    return (
      <main>
        <EntryDay add={null} date="2026-10-08" total={null}>
          {stored.map((expense) => (
            <ExpenseRow
              expense={expense}
              key={expense.id}
              // The list is read again only after the answer.
              onDelete={async ({ id }) => {
                readAgain = () =>
                  setStored((rows) => rows.filter((row) => row.id !== id));
                await Promise.resolve();
              }}
              onEdit={() => undefined}
              workItem={null}
            />
          ))}
        </EntryDay>
      </main>
    );
  };
  await mountPage("member", Expenses);

  const deleteRow = async (name: string) => {
    const opener = screen.getByRole("button", { name: `Actions: ${name}` });
    await act(async () => {
      opener.focus();
      fireEvent.click(opener);
    });
    const item = await screen.findByRole("menuitem", { name: remove });
    await act(async () => {
      item.focus();
      fireEvent.click(item);
    });
    const dialog = await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: remove }));
    });
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(document.activeElement === opener).toBe(true);
    await act(async () => readAgain());
    expect(opener.isConnected).toBe(false);
  };

  await deleteRow("Court fee");
  expect(document.activeElement?.getAttribute("aria-label")).toBe(
    "Actions: Train",
  );
  await deleteRow("Train");
  const day = screen.getByRole("region", { name: /October/u });
  expect(document.activeElement === day).toBe(true);
});

test("a row names its work item, and its state only once it is no draft", async () => {
  await mountRow({ role: "member", recordedBy: VIEWER, status: "draft" });
  expect(screen.getByText("Harbour dispute")).toBeTruthy();
  expect(screen.queryByText(messages.billing.statuses.draft)).toBeNull();
  testing.cleanup();
  await mountRow({ role: "member", recordedBy: VIEWER, status: "approved" });
  expect(screen.getByText(messages.billing.statuses.approved)).toBeTruthy();
});
