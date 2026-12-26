import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/expenses",
});

const { act, Suspense } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-query-options");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { entitySummariesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { ExpenseListView } = await import("./expense-list-view");

const VIEWER = "viewer-1";
const WORKSPACE = "00000000-0000-7000-8000-00000000f003";
const WORK_ITEM = "00000000-0000-7000-8000-00000000f004";
const DAY = "2026-10-08";
const OPENED_AT = "2026-10-08T10:00:00.000Z";
const CHANGED_AT = "2026-10-08T10:05:00.000Z";
const originalFetch = globalThis.fetch;

afterEach(async () => {
  mock.restore();
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const draft = {
  id: "expense-1",
  matterId: WORK_ITEM,
  matterReference: { type: "available" },
  dateIncurred: DAY,
  amount: 1250,
  currency: "USD",
  category: "filing_fee",
  description: "Court fee",
  billable: true,
  markup: 0,
  status: "draft",
  userId: VIEWER,
  userName: null,
  updatedAt: OPENED_AT,
};
type StoredExpense = typeof draft;

const WRITE = v.record(v.string(), v.unknown());

/** A fake API over one expense; an edit is stored under a new version. */
const serve = (initial: Partial<StoredExpense>) => {
  const server = {
    expense: { ...draft, ...initial },
    /** Whether the list can be read. */
    readable: true,
    /** Whether the expense is still there at all. */
    exists: true,
    writes: [] as { method: string; body: v.InferOutput<typeof WRITE> }[],
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (!url.pathname.endsWith(`/expenses/${WORKSPACE}`)) {
        return Response.json(null);
      }
      if (request.method === "GET") {
        if (!server.readable) {
          return new Response("unavailable", { status: 503 });
        }
        const query = url.searchParams;
        const { dateIncurred, status } = server.expense;
        const shown =
          server.exists &&
          dateIncurred >= (query.get("dateFrom") ?? "") &&
          dateIncurred <= (query.get("dateTo") ?? "9999-12-31") &&
          status === (query.get("status") ?? status);
        return Response.json({
          items: shown ? [server.expense] : [],
          limit: 100,
          nextCursor: null,
        });
      }
      const body = v.parse(WRITE, await request.json());
      server.writes.push({ method: request.method, body });
      if (!server.exists) {
        return Response.json({ code: "not_found" }, { status: 404 });
      }
      if (body["expectedUpdatedAt"] !== server.expense.updatedAt) {
        return Response.json(
          { code: "version_conflict", message: "Changed" },
          { status: 409 },
        );
      }
      return Response.json({ id: server.expense.id });
    },
    { preconnect: () => undefined },
  );
  return server;
};

const mount = async (initial: Partial<StoredExpense> = {}) => {
  const server = serve(initial);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(rootKeys.role, "owner");
  client.setQueryData(entitySummariesOptions(WORKSPACE).queryKey, [
    { id: WORK_ITEM, name: "Lease" },
  ]);
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { id: VIEWER } }),
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () => (
      <Suspense fallback={null}>
        <ExpenseListView
          dateFrom={DAY}
          dateTo={DAY}
          grant={ownerGrant(BILLING_MATTER_READ_PERMISSION)}
          workspaceId={WORKSPACE}
        />
      </Suspense>
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <router.RouterProvider router={appRouter} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("Court fee");
  return { client, server };
};

const press = async (within_: Pick<typeof screen, "getByRole">, name: string) =>
  await act(async () => {
    fireEvent.click(within_.getByRole("button", { name }));
  });

const type = async (label: string, value: string) =>
  await act(async () => {
    fireEvent.change(within(screen.getByRole("dialog")).getByLabelText(label), {
      target: { value },
    });
  });

const openEditor = async () => {
  await press(screen, messages.common.edit);
  await screen.findByRole("dialog");
};

const save = async () =>
  await press(within(screen.getByRole("dialog")), messages.common.save);

const { amount: amountLabel } = messages.billing;
const { currency: currencyLabel, description } = messages.common;

const TAKE_STORED = {
  name: messages.billing.quickEntry.useStored,
  description: "Changed meanwhile to: €9.90",
};

describe("editing an expense", () => {
  test("an amount whose minor units stay the same is sent with its new currency", async () => {
    const { server } = await mount();
    await openEditor();
    await type(currencyLabel, "JPY");
    await type(amountLabel, "1250");
    await save();
    await waitFor(() => expect(server.writes).toHaveLength(1));
    expect(server.writes.at(0)?.body).toEqual({
      id: "expense-1",
      expectedUpdatedAt: OPENED_AT,
      amount: 1250,
      currency: "JPY",
    });
  });

  test("a field changed by both says what is stored before it is replaced", async () => {
    const { server } = await mount();
    await openEditor();
    await type(amountLabel, "20");
    await type(description, "Filing fee");
    server.expense = {
      ...draft,
      amount: 990,
      currency: "EUR",
      updatedAt: CHANGED_AT,
    };
    await save();

    expect(await screen.findByRole("button", TAKE_STORED)).toBeTruthy();
    // The description was changed here alone.
    expect(
      screen.getAllByRole("button", {
        name: messages.billing.quickEntry.useStored,
      }),
    ).toHaveLength(1);
    expect(
      within(screen.getByRole("dialog")).getByLabelText(amountLabel),
    ).toHaveProperty("value", "20.00");
    await save();
    await waitFor(() => expect(server.writes).toHaveLength(2));
    expect(server.writes.at(1)?.body).toEqual({
      id: "expense-1",
      expectedUpdatedAt: CHANGED_AT,
      amount: 2000,
      currency: "USD",
      description: "Filing fee",
    });
  });

  test("a stored amount taken over comes with its currency and is not sent", async () => {
    const { server } = await mount();
    await openEditor();
    await type(amountLabel, "20");
    await type(description, "Filing fee");
    server.expense = {
      ...draft,
      amount: 990,
      currency: "EUR",
      updatedAt: CHANGED_AT,
    };
    await save();

    expect(await screen.findByRole("button", TAKE_STORED)).toBeTruthy();
    // The description was changed here alone.
    expect(
      screen.getAllByRole("button", {
        name: messages.billing.quickEntry.useStored,
      }),
    ).toHaveLength(1);
    await press(
      within(screen.getByRole("dialog")),
      messages.billing.quickEntry.useStored,
    );
    const form = within(screen.getByRole("dialog"));
    expect(form.getByLabelText(amountLabel)).toHaveProperty("value", "9.90");
    expect(form.getByLabelText(currencyLabel)).toHaveProperty("value", "EUR");
    expect(screen.queryByRole("button", TAKE_STORED) === null).toBe(true);
    await save();
    await waitFor(() => expect(server.writes).toHaveLength(2));
    expect(server.writes.at(1)?.body).toEqual({
      id: "expense-1",
      expectedUpdatedAt: CHANGED_AT,
      description: "Filing fee",
    });
  });

  test("an expense moved out of the shown days keeps what was typed and is saved", async () => {
    const { server } = await mount();
    await openEditor();
    await type(description, "Filing fee");
    server.expense = {
      ...draft,
      dateIncurred: "2026-09-01",
      updatedAt: CHANGED_AT,
    };
    await save();
    await screen.findByText(messages.billing.expenses.noExpenses);
    expect(
      within(screen.getByRole("dialog")).getByLabelText(description),
    ).toHaveProperty("value", "Filing fee");
    await save();
    await waitFor(() => expect(server.writes).toHaveLength(2));
    expect(server.writes.at(1)?.body).toEqual({
      id: "expense-1",
      expectedUpdatedAt: CHANGED_AT,
      description: "Filing fee",
    });
  });

  test("an expense approved under the form keeps what was typed, to copy", async () => {
    const { server } = await mount();
    await openEditor();
    await type(description, "Filing fee");
    server.expense = { ...draft, status: "approved", updatedAt: CHANGED_AT };
    await save();
    expect((await screen.findByRole("alert")).textContent).toBe(
      messages.billing.quickEntry.noLongerDraft,
    );
    expect(
      within(screen.getByRole("dialog")).getByLabelText(description),
    ).toHaveProperty("value", "Filing fee");
  });
});

test("a changed expense that cannot be read again is said, and never edited from what was loaded before", async () => {
  const toasts = spyOn(stellaToast, "add");
  const { server } = await mount();
  await openEditor();
  await type(amountLabel, "20");
  server.expense = {
    ...draft,
    amount: 990,
    currency: "EUR",
    updatedAt: CHANGED_AT,
  };
  server.readable = false;
  await save();
  await waitFor(() =>
    expect(JSON.stringify(toasts.mock.calls)).toContain(
      "The changed entry could not be read.",
    ),
  );
  expect(
    within(screen.getByRole("dialog")).getByLabelText(amountLabel),
  ).toHaveProperty("value", "20");

  server.readable = true;
  await save();
  expect(await screen.findByRole("button", TAKE_STORED)).toBeTruthy();
});

test("an expense deleted under the form keeps what was typed, to copy", async () => {
  const { server } = await mount();
  await openEditor();
  await type(description, "Filing fee");
  server.exists = false;
  await save();
  expect((await screen.findByRole("alert")).textContent).toBe(
    messages.billing.quickEntry.noLongerDraft,
  );
  expect(
    within(screen.getByRole("dialog")).getByLabelText(description),
  ).toHaveProperty("value", "Filing fee");
});

test("the question about deleting an expense stays about the one it named", async () => {
  const { client, server } = await mount();
  await press(screen, messages.billing.expenses.deleteExpense);
  const question = await screen.findByRole("alertdialog");
  const asked = question.textContent;
  server.expense = {
    ...draft,
    amount: 99_000,
    description: "Expert opinion",
    updatedAt: CHANGED_AT,
  };
  await act(async () => {
    await client.invalidateQueries();
  });
  await waitFor(() =>
    expect(document.body.textContent).toContain("Expert opinion"),
  );
  expect(question.textContent).toBe(asked);
  await press(within(question), messages.billing.expenses.deleteExpense);
  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)).toMatchObject({
    method: "DELETE",
    body: { expectedUpdatedAt: OPENED_AT },
  });
});
