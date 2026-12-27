import { Suspense } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryClient as Client } from "@tanstack/react-query";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/expenses",
});

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const query = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-query-options");
const { localISODate } = await import("@/lib/local-iso-date");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { BILLING_MATTER_READ_PERMISSION } = await import("@stll/permissions");
const { expensesOptions } = await import("@/lib/workspaces/queries/expenses");
const { MatterExpenses } = await import("./matter-expenses");

type Expense = Awaited<
  ReturnType<NonNullable<ReturnType<typeof expensesOptions>["queryFn"]>>
>[number];

const WORKSPACE = "matter-1";
const USER = "user-1";
const WORK_ITEM = toSafeId<"entity">("work-item-1");
const OPENED_AT = "2026-10-08T10:00:00.000Z";
const CHANGED_AT = "2026-10-08T11:00:00.000Z";

const draftExpense = (overrides: Partial<Expense> = {}): Expense => ({
  id: toSafeId<"expense">("expense-1"),
  userId: USER,
  matterId: WORK_ITEM,
  matterReference: null,
  dateIncurred: localISODate(),
  amount: cents(4500),
  currency: "CZK",
  category: "filing_fee",
  description: "Court fee",
  invoiceDescription: null,
  billable: true,
  markup: 10,
  status: "draft",
  userName: "Timekeeper One",
  createdAt: OPENED_AT,
  updatedAt: OPENED_AT,
  ...overrides,
});

const patchBody = v.looseObject({
  expectedUpdatedAt: v.string(),
  description: v.optional(v.string()),
});

let stored = draftExpense();
let patches: unknown[] = [];
/** How the server answers beyond the stored expense. */
let answers: "all" | "writes-only" | "gone" = "all";
const originalFetch = globalThis.fetch;

beforeEach(() => {
  stored = draftExpense();
  patches = [];
  answers = "all";
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname, searchParams } = new URL(request.url);
      if (pathname.endsWith(`/entities/${WORKSPACE}/summaries`)) {
        return Response.json({
          items: [{ id: WORK_ITEM, name: "Harbour dispute" }],
          nextCursor: null,
        });
      }
      if (!pathname.endsWith(`/expenses/${WORKSPACE}`)) {
        return Response.json({ code: "not_found" }, { status: 404 });
      }
      if (request.method === "GET") {
        if (answers === "writes-only") {
          return new Response("unavailable", { status: 503 });
        }
        const { dateIncurred, status } = stored;
        const shown =
          answers !== "gone" &&
          dateIncurred >= (searchParams.get("dateFrom") ?? "") &&
          dateIncurred <= (searchParams.get("dateTo") ?? "9999-12-31") &&
          status === (searchParams.get("status") ?? status);
        return Response.json({
          items: shown ? [stored] : [],
          limit: 100,
          nextCursor: null,
        });
      }
      const sent: unknown = await request.json();
      patches.push(sent);
      if (answers === "gone") {
        return Response.json({ code: "not_found" }, { status: 404 });
      }
      const body = v.parse(patchBody, sent);
      if (body.expectedUpdatedAt !== stored.updatedAt) {
        return Response.json(
          { code: "version_conflict", message: "Changed" },
          { status: 409 },
        );
      }
      stored = {
        ...stored,
        description: body.description ?? stored.description,
        updatedAt: "2026-10-08T12:00:00.000Z",
      };
      return Response.json({ id: stored.id });
    },
    { preconnect: () => undefined },
  );
});

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

/** Reads the matter's billing and may write none of it. */
const seedReader = (client: Client) => {
  client.setQueryData(rootKeys.role, "external");
  client.setQueryData(rootKeys.activeMember, {
    role: "external",
    billingAccess: true,
  });
};

const openPage = async (
  seed: (client: Client) => void = (client) => {
    client.setQueryData(rootKeys.role, "owner");
  },
) => {
  const client = new query.QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  seed(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { id: USER } }),
  });
  const expensesRoute = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () => (
      <Suspense fallback={null}>
        <MatterExpenses
          grant={ownerGrant(BILLING_MATTER_READ_PERMISSION)}
          workspaceId={WORKSPACE}
        />
      </Suspense>
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([expensesRoute])]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  render(
    <query.QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <router.RouterProvider router={appRouter} />
        </FormattingProvider>
      </IntlProvider>
    </query.QueryClientProvider>,
  );
  return client;
};

const chooseAction = async (name: string) => {
  fireEvent.click(
    await screen.findByRole("button", {
      name: `${messages.common.actions}: Court fee`,
    }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name }));
};

const openEditor = async () => {
  await openPage();
  await chooseAction(messages.common.edit);
  await screen.findByLabelText(messages.common.description);
};

const editor = () => within(screen.getByRole("dialog"));

const describeAs = async (description: string) => {
  await act(async () => {
    fireEvent.change(editor().getByLabelText(messages.common.description), {
      target: { value: description },
    });
  });
};

const markupShown = () => {
  const field = editor().getByLabelText(messages.billing.expenses.markup);
  return field instanceof HTMLInputElement ? field.value : null;
};

const save = async () => {
  await act(async () => {
    fireEvent.click(
      editor().getByRole("button", { name: messages.common.save }),
    );
  });
};

test("an edit sends only what the person changed, and nothing when nothing did", async () => {
  await openEditor();
  await describeAs("Court fee, second instance");
  await save();
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(patches).toEqual([
    {
      id: "expense-1",
      expectedUpdatedAt: OPENED_AT,
      description: "Court fee, second instance",
    },
  ]);
  cleanup();

  stored = draftExpense();
  await openEditor();
  await save();
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(patches).toHaveLength(1);
});

test("an expense changed under the form comes back with its new values and what was typed", async () => {
  await openEditor();
  await describeAs("Court fee, second instance");
  stored = draftExpense({
    amount: cents(9900),
    markup: 25,
    updatedAt: CHANGED_AT,
  });
  const toasts = spyOn(stellaToast, "add");
  try {
    await save();
    await waitFor(() => expect(markupShown()).toBe("25"));
    expect(toasts.mock.calls).toMatchObject([
      [{ title: messages.billing.quickEntry.changed }],
    ]);
  } finally {
    toasts.mockRestore();
  }
  expect(stored.description).toBe("Court fee");
  expect(editor().getByLabelText(messages.billing.amount)).toHaveProperty(
    "value",
    "99.00",
  );
  expect(editor().getByLabelText(messages.common.description)).toHaveProperty(
    "value",
    "Court fee, second instance",
  );

  await save();
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(patches.at(1)).toEqual({
    id: "expense-1",
    expectedUpdatedAt: CHANGED_AT,
    description: "Court fee, second instance",
  });
  expect(stored).toMatchObject({ amount: 9900, markup: 25 });
});

const TAKE_STORED = {
  name: messages.billing.quickEntry.useStored,
  description: "Changed meanwhile to: €9.90",
};

test("an amount and a currency changed by both name what is stored, and go back whole", async () => {
  await openEditor();
  await act(async () => {
    fireEvent.change(editor().getByLabelText(messages.billing.amount), {
      target: { value: "20" },
    });
  });
  stored = draftExpense({
    amount: cents(990),
    currency: "EUR",
    updatedAt: CHANGED_AT,
  });
  await save();

  expect(await screen.findByRole("button", TAKE_STORED)).toBeTruthy();
  expect(editor().getByLabelText(messages.billing.amount)).toHaveProperty(
    "value",
    "20.00",
  );
  await save();
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches.at(1)).toEqual({
    id: "expense-1",
    expectedUpdatedAt: CHANGED_AT,
    amount: 2000,
    currency: "CZK",
  });
});

test("a stored amount taken over comes with its currency and is not sent", async () => {
  await openEditor();
  await act(async () => {
    fireEvent.change(editor().getByLabelText(messages.billing.amount), {
      target: { value: "20" },
    });
  });
  stored = draftExpense({
    amount: cents(990),
    currency: "EUR",
    updatedAt: CHANGED_AT,
  });
  await save();

  expect(await screen.findByRole("button", TAKE_STORED)).toBeTruthy();
  const taken = await screen.findByRole("button", TAKE_STORED);
  await act(async () => {
    fireEvent.click(taken);
  });
  expect(editor().getByLabelText(messages.billing.amount)).toHaveProperty(
    "value",
    "9.90",
  );
  expect(editor().getByLabelText(messages.common.currency)).toHaveProperty(
    "value",
    "EUR",
  );
  expect(screen.queryByRole("button", TAKE_STORED) === null).toBe(true);
  await save();
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(patches).toHaveLength(1);
});

test("an expense moved out of the shown month keeps what was typed and is saved", async () => {
  await openEditor();
  await describeAs("Filing fee");
  stored = draftExpense({ dateIncurred: "2020-01-07", updatedAt: CHANGED_AT });
  await save();
  await screen.findByText(messages.billing.month.noExpenses);
  expect(editor().getByLabelText(messages.common.description)).toHaveProperty(
    "value",
    "Filing fee",
  );
  await save();
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches.at(1)).toEqual({
    id: "expense-1",
    expectedUpdatedAt: CHANGED_AT,
    description: "Filing fee",
  });
});

test("an expense approved under the form keeps what was typed, to copy", async () => {
  await openEditor();
  await describeAs("Filing fee");
  stored = draftExpense({ status: "approved", updatedAt: CHANGED_AT });
  await save();
  expect((await screen.findByRole("alert")).textContent).toBe(
    messages.billing.quickEntry.noLongerDraft,
  );
  expect(editor().getByLabelText(messages.common.description)).toHaveProperty(
    "value",
    "Filing fee",
  );
});

test("a changed expense that cannot be read again is said, and never edited from what was loaded before", async () => {
  await openEditor();
  await act(async () => {
    fireEvent.change(editor().getByLabelText(messages.billing.amount), {
      target: { value: "20" },
    });
  });
  stored = draftExpense({
    amount: cents(990),
    currency: "EUR",
    updatedAt: CHANGED_AT,
  });
  answers = "writes-only";
  const toasts = spyOn(stellaToast, "add");
  try {
    await save();
    await waitFor(() =>
      expect(JSON.stringify(toasts.mock.calls)).toContain(
        "The changed entry could not be read.",
      ),
    );
  } finally {
    toasts.mockRestore();
  }
  expect(editor().getByLabelText(messages.billing.amount)).toHaveProperty(
    "value",
    "20",
  );

  answers = "all";
  await save();
  expect(await screen.findByRole("button", TAKE_STORED)).toBeTruthy();
});

test("an expense deleted under the form keeps what was typed, to copy", async () => {
  await openEditor();
  await describeAs("Filing fee");
  answers = "gone";
  await save();
  expect((await screen.findByRole("alert")).textContent).toBe(
    messages.billing.quickEntry.noLongerDraft,
  );
  expect(editor().getByLabelText(messages.common.description)).toHaveProperty(
    "value",
    "Filing fee",
  );
});

test("the question about deleting an expense stays about the one it named", async () => {
  const client = await openPage();
  await chooseAction(messages.billing.expenses.deleteExpense);
  const question = await screen.findByRole("alertdialog");
  const asked = question.textContent;
  stored = draftExpense({
    amount: cents(99_000),
    description: "Expert opinion",
    updatedAt: CHANGED_AT,
  });
  await act(async () => {
    await client.invalidateQueries();
  });
  await waitFor(() =>
    expect(document.body.textContent).toContain("Expert opinion"),
  );
  expect(question.textContent).toBe(asked);
  await act(async () => {
    fireEvent.click(
      within(question).getByRole("button", {
        name: messages.billing.expenses.deleteExpense,
      }),
    );
  });
  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches.at(0)).toMatchObject({ expectedUpdatedAt: OPENED_AT });
});

const addButtons = () =>
  screen.queryAllByRole("button", {
    name: new RegExp(`^${messages.billing.expenses.addExpense}`, "u"),
  });

test("adding is offered beside the month and on its day", async () => {
  await openPage();
  await screen.findByText("Court fee");
  expect(addButtons()).toHaveLength(2);
});

test.each([{ shown: "a month" }, { shown: "no expense at all" }] as const)(
  "someone who may only read is never offered to add, over $shown",
  async ({ shown }) => {
    if (shown === "no expense at all") {
      answers = "gone";
    }
    await openPage(seedReader);
    await screen.findByText(
      shown === "a month" ? "Court fee" : messages.billing.month.noExpenses,
    );
    expect(addButtons()).toEqual([]);
  },
);
