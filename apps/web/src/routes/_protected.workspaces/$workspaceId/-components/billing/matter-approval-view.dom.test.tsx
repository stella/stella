import { Suspense } from "react";
import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryClient as Client } from "@tanstack/react-query";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as v from "valibot";

import { BILLING_STATUS } from "@stll/api-contract";
import { TIME_ENTRIES_APPROVAL_BATCH_MAX } from "@stll/api-contract/limits";
import type { TimeApprovalRefusal } from "@stll/api-contract/time-entries";
import type { TimeEntry } from "@stll/api-contract/time-entry-types";
import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/timesheets",
});

const WORKSPACE = "matter-1";
const USER = "approver-1";
const ORGANIZATION = "organization-1";

const entry = (id: string, overrides: Partial<TimeEntry> = {}): TimeEntry =>
  ({
    id,
    source: "manual",
    status: "submitted",
    activityCode: null,
    billable: true,
    billedMinutes: 90,
    createdAt: "2026-10-08T10:00:00Z",
    currency: "CZK",
    dateWorked: "2026-10-08",
    durationMinutes: 90,
    invoiceNarrative: null,
    narrative: `Narrative ${id}`,
    narrativeLanguage: null,
    noCharge: false,
    rateAtEntry: 300_000,
    returnComment: null,
    taskCode: null,
    timerStartedAt: null,
    timerStoppedAt: null,
    timezoneId: "Europe/Prague",
    updatedAt: null,
    userId: "timekeeper-1",
    userName: "Timekeeper One",
    workItemId: null,
    workItemReference: null,
    ...overrides,
  }) satisfies TimeEntry;

/** One row of the expense list, as the web client reads it from the API. */
type Expense = Awaited<
  ReturnType<NonNullable<ReturnType<typeof expensesOptions>["queryFn"]>>
>[number];

const expense = (id: string, overrides: Partial<Expense> = {}): Expense =>
  ({
    id: toSafeId<"expense">(id),
    userId: "timekeeper-1",
    matterId: null,
    matterReference: null,
    dateIncurred: "2026-10-08",
    amount: cents(4500),
    currency: "CZK",
    category: "filing_fee",
    description: `Expense ${id}`,
    invoiceDescription: null,
    billable: true,
    markup: 0,
    status: "draft",
    userName: "Timekeeper One",
    createdAt: "2026-10-08T10:00:00Z",
    updatedAt: null,
    ...overrides,
  }) satisfies Expense;

type Server = {
  entries: Map<string, TimeEntry>;
  expenses: Map<string, Expense>;
  /** Time entries the API refuses to approve or return, with the reason. */
  refusals: Map<string, TimeApprovalRefusal>;
  /** Expenses the API refuses to change, as it does once one is billed. */
  expenseRefusals: Set<string>;
  approveCalls: string[][];
  returnCalls: unknown[];
  expenseCalls: unknown[];
  /**
   * While set, each return or expense change is recorded and then waits for
   * the test to release it, so several can be in flight at once.
   */
  holdWrites: boolean;
  /** One release per held request, in arrival order. */
  held: (() => void)[];
  /** Items per list page; past it, a page answers with a cursor. */
  pageSize: number;
  /** Cursors the lists handed out, each with the offset it resumes at. */
  cursors: Map<string, number>;
  listRequests: ListRequest[];
  /** Lists the API fails to answer. */
  failingLists: Set<ListRequest["list"]>;
  prefillReads: number;
  listReads: number;
};
type ListRequest = {
  list: "time-entries" | "expenses";
  status: string | null;
  cursor: string | null;
};
const server: Server = {
  entries: new Map(),
  expenses: new Map(),
  refusals: new Map(),
  expenseRefusals: new Set(),
  approveCalls: [],
  returnCalls: [],
  expenseCalls: [],
  holdWrites: false,
  held: [],
  pageSize: 100,
  cursors: new Map(),
  listRequests: [],
  failingLists: new Set(),
  prefillReads: 0,
  listReads: 0,
};

/** The API's comparison of what the caller read with what is stored. */
const isStale = (
  current: { updatedAt: string | null } | undefined,
  expected: string | null | undefined,
) =>
  current !== undefined &&
  expected !== undefined &&
  current.updatedAt !== expected;

const reviewBody = v.object({
  ids: v.array(v.string()),
  comment: v.optional(v.string()),
  expectedVersions: v.optional(
    v.array(v.object({ id: v.string(), updatedAt: v.nullable(v.string()) })),
  ),
});

const versionConflict = () =>
  Response.json(
    { code: "version_conflict", message: "Changed; reload and try again" },
    { status: 409 },
  );

/** One page of a status-filtered list, resuming at the cursor it was sent. */
const listPage = (
  list: ListRequest["list"],
  items: readonly { status: string }[],
  url: URL,
) => {
  const status = url.searchParams.get("status");
  const cursor = url.searchParams.get("cursor");
  server.listRequests.push({ list, status, cursor });
  if (server.failingLists.has(list)) {
    return Response.json({ message: "Unavailable" }, { status: 503 });
  }
  const start = cursor === null ? 0 : server.cursors.get(cursor);
  if (start === undefined) {
    return Response.json({ message: "Invalid cursor" }, { status: 400 });
  }
  const matching = items.filter((item) => item.status === status);
  const end = start + server.pageSize;
  const nextCursor =
    end < matching.length ? `${list}.${status ?? "any"}.${String(end)}` : null;
  if (nextCursor !== null) {
    server.cursors.set(nextCursor, end);
  }
  return Response.json({
    items: matching.slice(start, end),
    limit: server.pageSize,
    nextCursor,
  });
};

const holdIfAsked = async () => {
  if (server.holdWrites) {
    await new Promise<void>((resolve) => {
      server.held.push(resolve);
    });
  }
};

// The API's own shapes: a list page, a per-entry approval outcome, a returned
// entry, an updated expense, its error bodies, and the invoice prefill of a
// matter whose time is all still in draft.
const emptyPrefill = {
  currency: "CZK",
  language: "cs",
  invoiceDate: "2026-10-25",
  taxableSupplyDate: "2026-10-25",
  dueDays: 14,
  dueDaysSource: "default",
  seller: null,
  sellerSource: "none",
  issueBlockers: [
    {
      code: "invoice_seller_profile_missing",
      party: "settings",
      field: "sellerProfile",
    },
    {
      code: "invoice_number_series_missing",
      party: "settings",
      field: "numberSeries",
    },
  ],
  clientId: null,
  buyer: { buyerName: null },
  buyerSource: "none",
  vat: {
    vatTreatment: "domestic_vat",
    vatRateBps: 0,
    reason: "no_seller_profile",
  },
  vatRatePeriods: [],
  billingMode: "hourly",
  flatFeeAmount: null,
  timeEntries: [],
  expenses: [],
};

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname.endsWith("/approve")) {
      const { ids, expectedVersions } = v.parse(
        reviewBody,
        await request.json(),
      );
      server.approveCalls.push(ids);
      if (ids.length > TIME_ENTRIES_APPROVAL_BATCH_MAX) {
        return Response.json(
          {
            type: "validation",
            on: "body",
            property: "/ids",
            message: `Invalid length: Expected <=${String(TIME_ENTRIES_APPROVAL_BATCH_MAX)}`,
          },
          { status: 422 },
        );
      }
      const results = ids.map((id) => {
        const reason = server.refusals.get(id);
        if (reason) {
          return { id, status: "refused", reason };
        }
        const current = server.entries.get(id);
        const seen = expectedVersions?.find((version) => version.id === id);
        if (isStale(current, seen?.updatedAt)) {
          return { id, status: "refused", reason: "version_conflict" };
        }
        if (current) {
          server.entries.set(id, { ...current, status: "approved" });
        }
        return { id, status: "approved" };
      });
      return Response.json({ results });
    }
    if (
      request.method === "POST" &&
      url.pathname.endsWith("/approval-queue/return")
    ) {
      const body: unknown = await request.json();
      server.returnCalls.push(body);
      const { ids } = v.parse(
        v.object({ ids: v.array(v.string()), comment: v.string() }),
        body,
      );
      await holdIfAsked();
      const results = ids.map((id) => {
        const reason = server.refusals.get(id);
        if (reason) {
          return { id, status: "refused", reason };
        }
        const current = server.entries.get(id);
        if (current) {
          server.entries.set(id, { ...current, status: "draft" });
        }
        return { id, status: "returned" };
      });
      return Response.json({ results });
    }
    if (
      request.method === "PATCH" &&
      url.pathname.endsWith(`/expenses/${WORKSPACE}`)
    ) {
      const body: unknown = await request.json();
      server.expenseCalls.push(body);
      const { expectedUpdatedAt, id, status } = v.parse(
        v.object({
          expectedUpdatedAt: v.optional(v.nullable(v.string())),
          id: v.string(),
          status: v.picklist(["draft", "approved"]),
        }),
        body,
      );
      await holdIfAsked();
      if (server.expenseRefusals.has(id)) {
        return Response.json(
          { message: "Cannot edit a billed or written-off expense" },
          { status: 400 },
        );
      }
      const current = server.expenses.get(id);
      if (isStale(current, expectedUpdatedAt)) {
        return versionConflict();
      }
      if (current) {
        server.expenses.set(id, { ...current, status });
      }
      return Response.json({ id });
    }
    if (request.method === "GET" && url.pathname.endsWith("/prefill")) {
      server.prefillReads += 1;
      return Response.json(emptyPrefill);
    }
    if (
      request.method === "GET" &&
      url.pathname.endsWith(`/time-entries/${WORKSPACE}`)
    ) {
      server.listReads += 1;
      return listPage("time-entries", [...server.entries.values()], url);
    }
    if (
      request.method === "GET" &&
      url.pathname.endsWith(`/expenses/${WORKSPACE}`)
    ) {
      return listPage("expenses", [...server.expenses.values()], url);
    }
    throw new Error(`Unexpected request: ${request.method} ${request.url}`);
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const query = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-query-options");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { INVOICE_PREFILL_PERMISSION } =
  await import("@/lib/organization/permissions/permission-grant");
const { invoicePrefillOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { timeEntriesOptions } =
  await import("@/lib/workspaces/queries/time-entries");
const { expensesOptions } = await import("@/lib/workspaces/queries/expenses");
const { workspacesKeys } = await import("@/lib/workspaces/queries.logic");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MatterTimeTabs } = await import("./matter-time-tabs");
const { MatterApprovalView } = await import("./matter-approval-view");
const { usePendingApprovalCount } = await import("./new-invoice-loader");
const { InvoiceComposer } =
  await import("@/components/billing/invoice-composer");

const SELECT_ENTRY = new RegExp(
  `^${messages.billing.approval.selectEntry}: `,
  "u",
);

const resetServer = (entries: TimeEntry[], expenses: Expense[] = []) => {
  server.entries = new Map(entries.map((item) => [item.id, item]));
  server.expenses = new Map(expenses.map((item) => [item.id, item]));
  server.refusals = new Map();
  server.expenseRefusals = new Set();
  server.approveCalls = [];
  server.returnCalls = [];
  server.expenseCalls = [];
  server.holdWrites = false;
  server.held = [];
  server.pageSize = 100;
  server.cursors = new Map();
  server.listRequests = [];
  server.failingLists = new Set();
  server.prefillReads = 0;
  server.listReads = 0;
};

afterEach(async () => {
  await testing.act(async () => {
    testing.cleanup();
  });
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const PREFILL = {
  grant: ownerGrant(INVOICE_PREFILL_PERMISSION),
  workspaceId: WORKSPACE,
};

/** Keeps the composer's prefill query observed, as the open composer does. */
const PrefillObserver = () => {
  query.useQuery(invoicePrefillOptions(PREFILL.grant, PREFILL));
  return null;
};

const ComposerFromPrefill = ({ pending }: { pending: number }) => {
  const { data } = query.useSuspenseQuery(
    invoicePrefillOptions(PREFILL.grant, PREFILL),
  );
  return (
    <InvoiceComposer
      grant={PREFILL.grant}
      pendingApprovalCount={pending}
      prefill={data}
      workspaceId={WORKSPACE}
    />
  );
};

const ComposerWithPendingCount = () => (
  <ComposerFromPrefill pending={usePendingApprovalCount(WORKSPACE)} />
);

const mount = async (
  role: "owner" | "member",
  page: () => ReactNode,
  seed: (client: Client) => void = () => undefined,
) => {
  const client = new query.QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  client.setQueryData(rootKeys.role, role);
  // Every row reads these; left unanswered, each of them would ask again.
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: ORGANIZATION,
      userId: USER,
    }),
    { timeMinimumUnitMinutes: null },
  );
  seed(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { id: USER } }),
  });
  const timesheets = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId/timesheets",
    validateSearch: (search: Record<string, unknown>) =>
      search["view"] === "approvals" ? { view: "approvals" as const } : {},
    component: page,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([timesheets])]),
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE}/timesheets`],
    }),
    isServer: false,
  });
  await appRouter.load();
  testing.render(
    <query.QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: USER,
              activeOrganizationId: ORGANIZATION,
              email: "approver@example.test",
              image: null,
              name: "Approver",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </query.QueryClientProvider>,
  );
  return client;
};

const approvalPage = () => (
  <>
    <PrefillObserver />
    <MatterApprovalView workspaceId={WORKSPACE} />
  </>
);

const seedLead =
  ({ billingAccess, lead }: { billingAccess: boolean; lead: string }) =>
  (client: Client) => {
    client.setQueryData(rootKeys.activeMember, {
      role: "member",
      billingAccess,
    });
    client.setQueryData(workspacesKeys.byId(WORKSPACE), {
      leadUserId: lead,
    });
  };

const rowOf = (narrative: string) => {
  const row = testing.screen.getByText(narrative).closest("li");
  if (!(row instanceof HTMLElement)) {
    throw new TypeError(`No row for ${narrative}`);
  }
  return row;
};

describe("matter approval view", () => {
  test.each([{ list: "time-entries" }, { list: "expenses" }] as const)(
    "a list of $list that cannot be read is said in place and read again",
    async ({ list }) => {
      resetServer([entry("entry-a")]);
      server.failingLists.add(list);
      await mount("owner", approvalPage);
      const retry = await testing.screen.findByRole("button", {
        name: messages.common.retry,
      });
      expect(testing.screen.queryByText("Narrative entry-a")).toBeNull();

      server.failingLists.clear();
      await testing.act(async () => {
        testing.fireEvent.click(retry);
      });
      await testing.screen.findByText("Narrative entry-a");
      expect(testing.screen.queryByRole("alert")).toBeNull();
    },
  );

  test("an approver approves one entry and the invoice prefill is read again", async () => {
    resetServer([entry("entry-a"), entry("entry-b")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await testing.waitFor(() => expect(server.prefillReads).toBe(1));

    await testing.act(async () => {
      testing.fireEvent.click(
        testing.within(rowOf("Narrative entry-a")).getByRole("button", {
          name: messages.billing.approve,
        }),
      );
    });

    await testing.waitFor(() =>
      expect(server.approveCalls).toEqual([["entry-a"]]),
    );
    // The approved entry moves to the approved list, where it can be returned.
    await testing.waitFor(() =>
      expect(
        testing
          .within(rowOf("Narrative entry-a"))
          .queryByRole("button", { name: messages.billing.approve }) === null,
      ).toBe(true),
    );
    await testing.waitFor(() => expect(server.prefillReads).toBe(2));
  });

  test("approving a selection sends one request with every selected entry", async () => {
    resetServer([entry("entry-a"), entry("entry-b"), entry("entry-c")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");

    for (const narrative of ["Narrative entry-a", "Narrative entry-c"]) {
      await testing.act(async () => {
        testing.fireEvent.click(
          testing.within(rowOf(narrative)).getByRole("checkbox", {
            name: SELECT_ENTRY,
          }),
        );
      });
    }
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", {
          name: "Approve 2 selected entries",
        }),
      );
    });

    await testing.waitFor(() =>
      expect(server.approveCalls).toEqual([["entry-a", "entry-c"]]),
    );
    await testing.waitFor(() =>
      expect(testing.screen.getByText("Narrative entry-c")).toBeTruthy(),
    );
    expect(server.approveCalls).toHaveLength(1);
    expect(testing.screen.getByText("Narrative entry-b")).toBeTruthy();
  });

  test("an entry changed after it was checked is unchecked, says so and is not approved", async () => {
    resetServer([entry("entry-a"), entry("entry-b")]);
    const client = await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    const checkbox = () =>
      testing.within(rowOf("Narrative entry-a")).getByRole("checkbox", {
        name: SELECT_ENTRY,
      });
    const check = async () =>
      await testing.act(async () => {
        testing.fireEvent.click(checkbox());
      });
    const approveSelected = async (name: string) =>
      await testing.act(async () => {
        testing.fireEvent.click(testing.screen.getByRole("button", { name }));
      });
    await check();
    server.entries.set(
      "entry-a",
      entry("entry-a", {
        billedMinutes: 480,
        updatedAt: "2026-10-09T10:00:00.000Z",
      }),
    );
    await testing.act(async () => {
      await client.invalidateQueries();
    });

    expect((await testing.screen.findByRole("alert")).textContent).toBe(
      messages.billing.quickEntry.changed,
    );
    expect(checkbox().getAttribute("aria-checked")).toBe("false");
    // The choice stays narrow: the button does not turn to the whole list.
    await approveSelected("Approve 0 selected entries");
    expect(server.approveCalls).toEqual([]);

    await check();
    await approveSelected("Approve 1 selected entry");
    await testing.waitFor(() =>
      expect(server.approveCalls).toEqual([["entry-a"]]),
    );
  });

  test("when the only checked entry leaves the list, nothing is approved until the person chooses again", async () => {
    resetServer([entry("entry-a"), entry("entry-b"), entry("entry-c")]);
    const client = await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.within(rowOf("Narrative entry-a")).getByRole("checkbox", {
          name: SELECT_ENTRY,
        }),
      );
    });
    server.entries.delete("entry-a");
    await testing.act(async () => {
      await client.invalidateQueries();
    });
    expect((await testing.screen.findByRole("status")).textContent).toBe(
      messages.billing.approval.choiceLeft,
    );
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", {
          name: "Approve 0 selected entries",
        }),
      );
    });
    expect(server.approveCalls).toEqual([]);

    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", {
          name: messages.common.clearSelection,
        }),
      );
    });
    expect(
      testing.screen.getByRole("button", { name: "Approve all 2 entries" }),
    ).toBeTruthy();
  });

  test("someone who cannot approve sees no approval controls", async () => {
    const draft = entry("entry-a");
    resetServer([draft]);
    // The matter's drafts are already cached, so any approval list that
    // mounts renders them at once rather than after a fetch.
    await mount("member", approvalPage, (client) => {
      client.setQueryData(
        timeEntriesOptions(WORKSPACE, USER, { status: "submitted" }).queryKey,
        [
          {
            ...draft,
            rateAtEntry:
              draft.rateAtEntry === null ? null : cents(draft.rateAtEntry),
          },
        ],
      );
      client.setQueryData(
        timeEntriesOptions(WORKSPACE, USER, { status: "approved" }).queryKey,
        [],
      );
      client.setQueryData(
        expensesOptions(PREFILL.grant, {
          ...PREFILL,
          filters: { status: "draft" },
        }).queryKey,
        [],
      );
      client.setQueryData(
        expensesOptions(PREFILL.grant, {
          ...PREFILL,
          filters: { status: "approved" },
        }).queryKey,
        [],
      );
    });
    await testing.waitFor(() => expect(server.prefillReads).toBe(1));

    expect(testing.screen.queryByText("Narrative entry-a")).toBeNull();
    expect(
      testing.screen.queryByRole("button", { name: messages.billing.approve }),
    ).toBeNull();
    expect(testing.screen.queryByRole("checkbox")).toBeNull();
    expect(server.listReads).toBe(0);
  });

  test("the matter lead with billing access approves its expenses, not its time", async () => {
    resetServer([entry("entry-a")], [expense("expense-a")]);
    await mount(
      "member",
      approvalPage,
      seedLead({ billingAccess: true, lead: USER }),
    );
    await testing.screen.findByText(/Expense expense-a/u);
    expect(testing.screen.queryByText("Narrative entry-a")).toBeNull();
    expect(server.listReads).toBe(0);

    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", { name: messages.billing.approve }),
      );
    });
    await testing.waitFor(() =>
      expect(server.expenses.get("expense-a")?.status).toBe("approved"),
    );
  });

  for (const { name, seed } of [
    {
      name: "a lead without billing access",
      seed: seedLead({ billingAccess: false, lead: USER }),
    },
    {
      name: "a member with billing access who does not lead the matter",
      seed: seedLead({ billingAccess: true, lead: "lead-1" }),
    },
  ]) {
    test(`${name} is offered no expense to approve`, async () => {
      resetServer([], [expense("expense-a")]);
      await mount("member", approvalPage, seed);
      await testing.waitFor(() => expect(server.prefillReads).toBe(1));

      expect(testing.screen.queryByText(/Expense expense-a/u)).toBeNull();
      expect(
        server.listRequests.filter(({ list }) => list === "expenses"),
      ).toEqual([]);
    });
  }

  test("a refused unpriced entry shows the reason on that entry only", async () => {
    resetServer([
      entry("entry-unpriced", { currency: "XXX", rateAtEntry: 0 }),
      entry("entry-priced"),
    ]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-unpriced");
    server.refusals.set("entry-unpriced", "unpriced");
    const unpriced = rowOf("Narrative entry-unpriced");
    expect(
      testing.within(unpriced).getByText(messages.billing.rates.noRateFound),
    ).toBeTruthy();

    for (const narrative of [
      "Narrative entry-unpriced",
      "Narrative entry-priced",
    ]) {
      await testing.act(async () => {
        testing.fireEvent.click(
          testing.within(rowOf(narrative)).getByRole("checkbox"),
        );
      });
    }
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", {
          name: "Approve 2 selected entries",
        }),
      );
    });

    const alert = await testing.screen.findByRole("alert");
    expect(alert.textContent).toBe(messages.billing.approval.refusals.unpriced);
    expect(rowOf("Narrative entry-unpriced").contains(alert)).toBe(true);
    expect(testing.screen.getAllByRole("alert")).toHaveLength(1);
    expect(server.approveCalls).toEqual([["entry-unpriced", "entry-priced"]]);

    // The refused entry stays chosen beside its reason, so the button still
    // means this choice and not every entry of the list.
    await testing.waitFor(() =>
      expect(
        testing.screen.getByRole("button", {
          name: "Approve 1 selected entry",
        }),
      ).toBeTruthy(),
    );
    expect(
      testing
        .within(rowOf("Narrative entry-unpriced"))
        .getByRole("checkbox")
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      testing.screen.queryByRole("button", {
        name: /^Approve all|^Approve \d+ entr/u,
      }),
    ).toBeNull();
  });

  test("an entry changed since it was shown is refused, shown anew and approved on the second look", async () => {
    resetServer([entry("entry-a"), entry("entry-b")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    server.entries.set(
      "entry-a",
      entry("entry-a", {
        durationMinutes: 480,
        billedMinutes: 480,
        updatedAt: "2026-10-09T10:00:00.000Z",
      }),
    );

    await clickIn(rowOf("Narrative entry-a"), messages.billing.approve);
    expect((await testing.screen.findByRole("alert")).textContent).toBe(
      messages.billing.approval.refusals.changed,
    );
    expect(server.entries.get("entry-a")?.status).toBe("submitted");
    await testing.waitFor(() =>
      expect(
        testing.within(rowOf("Narrative entry-a")).getByText("8 hr"),
      ).toBeTruthy(),
    );

    await clickIn(rowOf("Narrative entry-a"), messages.billing.approve);
    await testing.waitFor(() =>
      expect(server.entries.get("entry-a")?.status).toBe("approved"),
    );
  });

  test("the last waiting entry decided keeps a half-written return below it", async () => {
    resetServer(
      [entry("entry-a"), entry("entry-b", { status: "approved" })],
      [expense("expense-a")],
    );
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-b");
    const sections = () =>
      testing.screen
        .getAllByRole("region")
        .map((section) =>
          testing.within(section).getByRole("heading", { level: 3 }),
        )
        .map(({ textContent }) => textContent);
    const order = sections();
    expect(order).toEqual([
      messages.billing.approval.timeEntries,
      messages.common.expenses,
    ]);
    await chooseIn(
      rowOf("Narrative entry-b"),
      messages.billing.approval.return,
    );
    await typeReturnComment(rowOf("Narrative entry-b"), "Name the hearing");

    await clickIn(rowOf("Narrative entry-a"), messages.billing.approve);
    await testing.waitFor(() =>
      expect(
        testing
          .within(rowOf("Narrative entry-a"))
          .queryByRole("button", { name: messages.billing.approve }) === null,
      ).toBe(true),
    );

    expect(sections()).toEqual(order);
    expect(testing.screen.getByDisplayValue("Name the hearing")).toBeTruthy();
  });
});

const typeReturnComment = async (row: HTMLElement, comment: string) => {
  await testing.act(async () => {
    testing.fireEvent.change(
      testing.within(row).getByRole("textbox", {
        name: messages.billing.approval.returnComment,
      }),
      { target: { value: comment } },
    );
  });
};

const clickIn = async (row: HTMLElement, name: string) => {
  await testing.act(async () => {
    testing.fireEvent.click(testing.within(row).getByRole("button", { name }));
  });
};

/** Picks an action from the row's own menu. */
const chooseIn = async (row: HTMLElement, name: string) => {
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.within(row).getByRole("button", { name: /^Actions: /u }),
    );
  });
  const item = await testing.screen.findByRole("menuitem", { name });
  await testing.act(async () => {
    testing.fireEvent.click(item);
  });
};

/** Lets the `index`th held request reach its handler and answer. */
const releaseHeld = async (index: number) => {
  const release = server.held[index];
  if (!release) {
    throw new Error(`No held request at ${index}`);
  }
  await testing.act(async () => {
    release();
  });
};

describe("returning approved time to its timekeeper", () => {
  test("sends the trimmed comment, moves the entry back to draft and reads the invoice prefill again", async () => {
    resetServer([entry("entry-a", { status: "approved" })]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await testing.waitFor(() => expect(server.prefillReads).toBe(1));
    const row = rowOf("Narrative entry-a");
    // The reason is asked for only once the entry is to go back.
    expect(testing.within(row).queryByRole("textbox")).toBeNull();
    await chooseIn(row, messages.billing.approval.return);
    const revert = testing.within(row).getByRole("button", {
      name: messages.billing.approval.return,
    });
    // A blank comment cannot be sent: the API requires a reason.
    expect(revert.getAttribute("aria-disabled")).toBe("true");
    await typeReturnComment(row, "   ");
    expect(revert.getAttribute("aria-disabled")).toBe("true");

    const comment = "Add the client meeting to the narrative";
    await typeReturnComment(row, `  ${comment}\n`);
    await clickIn(row, messages.billing.approval.return);

    await testing.waitFor(() =>
      expect(server.returnCalls).toMatchObject([{ ids: ["entry-a"], comment }]),
    );
    // Back with its timekeeper as a draft, so it leaves the review lists
    // until it is submitted again.
    await testing.waitFor(() =>
      expect(testing.screen.queryByText("Narrative entry-a") === null).toBe(
        true,
      ),
    );
    await testing.waitFor(() => expect(server.prefillReads).toBe(2));
    expect(testing.screen.queryByRole("alert")).toBeNull();
  });

  test("a refused return shows the reason on that entry only", async () => {
    resetServer([
      entry("entry-locked", { status: "approved" }),
      entry("entry-open", { status: "approved" }),
    ]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-locked");
    await testing.waitFor(() => expect(server.prefillReads).toBe(1));
    server.refusals.set("entry-locked", "time_period_locked");
    const locked = rowOf("Narrative entry-locked");

    await chooseIn(locked, messages.billing.approval.return);
    await typeReturnComment(locked, "Wrong matter");
    await clickIn(locked, messages.billing.approval.return);

    const alert = await testing.screen.findByRole("alert");
    expect(alert.textContent).toBe(
      messages.billing.approval.returnRefusals.timePeriodLocked,
    );
    expect(rowOf("Narrative entry-locked").contains(alert)).toBe(true);
    expect(testing.screen.getAllByRole("alert")).toHaveLength(1);
    expect(server.returnCalls).toMatchObject([
      { ids: ["entry-locked"], comment: "Wrong matter" },
    ]);
    // Still approved, and nothing billable changed.
    expect(
      testing
        .within(rowOf("Narrative entry-locked"))
        .queryByRole("button", { name: messages.billing.approve }) === null,
    ).toBe(true);
    expect(server.prefillReads).toBe(1);
  });

  test("two returns in flight each settle on their own outcome", async () => {
    resetServer([
      entry("entry-locked", { status: "approved" }),
      entry("entry-open", { status: "approved" }),
    ]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-locked");
    server.refusals.set("entry-locked", "time_period_locked");
    server.holdWrites = true;

    for (const [narrative, comment] of [
      ["Narrative entry-locked", "Wrong matter"],
      ["Narrative entry-open", "Wrong date"],
    ] as const) {
      await chooseIn(rowOf(narrative), messages.billing.approval.return);
      await typeReturnComment(rowOf(narrative), comment);
      await clickIn(rowOf(narrative), messages.billing.approval.return);
    }
    // Both requests are in flight before either answers.
    await testing.waitFor(() => expect(server.held).toHaveLength(2));
    expect(server.returnCalls).toMatchObject([
      { ids: ["entry-locked"], comment: "Wrong matter" },
      { ids: ["entry-open"], comment: "Wrong date" },
    ]);

    await releaseHeld(0);
    const alert = await testing.screen.findByRole("alert");
    expect(alert.textContent).toBe(
      messages.billing.approval.returnRefusals.timePeriodLocked,
    );
    await releaseHeld(1);
    // The returned entry goes back to its timekeeper and leaves the list.
    await testing.waitFor(() =>
      expect(testing.screen.queryByText("Narrative entry-open") === null).toBe(
        true,
      ),
    );

    expect(rowOf("Narrative entry-locked").contains(alert)).toBe(true);
    expect(testing.screen.getAllByRole("alert")).toHaveLength(1);
  });
});

describe("returning checked time together", () => {
  test("checked submitted entries go back with one reason in one request", async () => {
    resetServer([entry("entry-a"), entry("entry-b"), entry("entry-c")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await testing.waitFor(() => expect(server.prefillReads).toBe(1));

    for (const narrative of ["Narrative entry-a", "Narrative entry-c"]) {
      await testing.act(async () => {
        testing.fireEvent.click(
          testing.within(rowOf(narrative)).getByRole("checkbox", {
            name: SELECT_ENTRY,
          }),
        );
      });
    }
    const returnSelected = testing.screen.getByRole("button", {
      name: "Return 2 selected entries",
    });
    expect(returnSelected.getAttribute("aria-disabled")).toBe("true");
    const bulkReason = testing.screen
      .getAllByRole("textbox", {
        name: messages.billing.approval.returnComment,
      })
      .find((field) => field.closest("li") === null);
    if (!bulkReason) {
      throw new Error("expected the selection's reason field");
    }
    await testing.act(async () => {
      testing.fireEvent.change(bulkReason, {
        target: { value: "Name the hearing" },
      });
    });
    await testing.act(async () => {
      testing.fireEvent.click(returnSelected);
    });

    await testing.waitFor(() =>
      expect(server.returnCalls).toMatchObject([
        { ids: ["entry-a", "entry-c"], comment: "Name the hearing" },
      ]),
    );
    await testing.waitFor(() =>
      expect(testing.screen.queryByText("Narrative entry-a") === null).toBe(
        true,
      ),
    );
    expect(testing.screen.queryByText("Narrative entry-c")).toBeNull();
    expect(testing.screen.getByText("Narrative entry-b")).toBeTruthy();
    expect(server.approveCalls).toEqual([]);
    await testing.waitFor(() => expect(server.prefillReads).toBe(2));
  });
});

describe("expense approval", () => {
  const canApprove = (description: string) =>
    testing
      .within(rowOf(description))
      .queryByRole("button", { name: messages.billing.approve }) !== null;

  for (const { from, to } of [
    { from: "draft", to: "approved" },
    { from: "approved", to: "draft" },
  ] as const) {
    test(`moving an expense from ${from} to ${to} sends that status and reads the invoice prefill again`, async () => {
      resetServer(
        [],
        [
          expense("expense-a", { status: from }),
          expense("expense-b", { status: from }),
        ],
      );
      await mount("owner", approvalPage);
      await testing.screen.findByText("Expense expense-a");
      await testing.waitFor(() => expect(server.prefillReads).toBe(1));

      const row = rowOf("Expense expense-a");
      await (from === "draft"
        ? clickIn(row, messages.billing.approve)
        : chooseIn(row, messages.billing.revertToDraft));

      await testing.waitFor(() =>
        expect(server.expenseCalls).toMatchObject([
          { id: "expense-a", expectedUpdatedAt: null, status: to },
        ]),
      );
      await testing.waitFor(() =>
        expect(canApprove("Expense expense-a")).toBe(to === "draft"),
      );
      await testing.waitFor(() => expect(server.prefillReads).toBe(2));
      // The other expense is untouched.
      expect(canApprove("Expense expense-b")).toBe(from === "draft");
      expect(testing.screen.queryByRole("alert")).toBeNull();
    });
  }

  test("a refused expense shows the failure on that expense only", async () => {
    resetServer([], [expense("expense-billed"), expense("expense-open")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Expense expense-billed");
    await testing.waitFor(() => expect(server.prefillReads).toBe(1));
    server.expenseRefusals.add("expense-billed");

    await clickIn(rowOf("Expense expense-billed"), messages.billing.approve);

    const alert = await testing.screen.findByRole("alert");
    expect(alert.textContent).toBe(messages.common.changeNotSaved);
    expect(rowOf("Expense expense-billed").contains(alert)).toBe(true);
    expect(testing.screen.getAllByRole("alert")).toHaveLength(1);
    expect(server.expenseCalls).toMatchObject([
      { id: "expense-billed", status: "approved" },
    ]);
    expect(
      testing
        .within(rowOf("Expense expense-billed"))
        .getByRole("button", { name: messages.billing.approve }),
    ).toBeTruthy();
    expect(server.prefillReads).toBe(1);
  });

  test("an expense changed since it was shown is refused and shows its new amount", async () => {
    resetServer([], [expense("expense-a")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Expense expense-a");
    server.expenses.set(
      "expense-a",
      expense("expense-a", {
        amount: cents(450_000),
        updatedAt: "2026-10-09T10:00:00.000Z",
      }),
    );

    await clickIn(rowOf("Expense expense-a"), messages.billing.approve);
    expect((await testing.screen.findByRole("alert")).textContent).toBe(
      messages.billing.approval.refusals.changed,
    );
    expect(server.expenses.get("expense-a")?.status).toBe("draft");
    await testing.waitFor(() =>
      expect(rowOf("Expense expense-a").textContent).toContain("4,500"),
    );

    await clickIn(rowOf("Expense expense-a"), messages.billing.approve);
    await testing.waitFor(() =>
      expect(server.expenses.get("expense-a")?.status).toBe("approved"),
    );
  });

  test("two expense changes in flight each settle on their own outcome", async () => {
    resetServer([], [expense("expense-billed"), expense("expense-open")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Expense expense-billed");
    server.expenseRefusals.add("expense-billed");
    server.holdWrites = true;

    for (const description of [
      "Expense expense-billed",
      "Expense expense-open",
    ]) {
      await clickIn(rowOf(description), messages.billing.approve);
    }
    // Both requests are in flight before either answers.
    await testing.waitFor(() => expect(server.held).toHaveLength(2));
    expect(server.expenseCalls).toMatchObject([
      { id: "expense-billed", status: "approved" },
      { id: "expense-open", status: "approved" },
    ]);

    await releaseHeld(0);
    const alert = await testing.screen.findByRole("alert");
    expect(alert.textContent).toBe(messages.common.changeNotSaved);
    await releaseHeld(1);
    await testing.waitFor(() =>
      expect(canApprove("Expense expense-open")).toBe(false),
    );

    expect(rowOf("Expense expense-billed").contains(alert)).toBe(true);
    expect(testing.screen.getAllByRole("alert")).toHaveLength(1);
    expect(
      testing.within(rowOf("Expense expense-open")).queryByRole("alert"),
    ).toBeNull();
  });
});

/**
 * Clicks every entry checkbox from inside one React click handler. React
 * flushes a render after each top-level change of a controlled input, so
 * hundreds of separate clicks re-render every row hundreds of times; clicks
 * nested in one handler still go through each real checkbox and its
 * `onCheckedChange`, and render once when the handler returns.
 */
const CLICK_EVERY_ENTRY_CHECKBOX = "Click every entry checkbox";
const ClickEveryEntryCheckbox = () => (
  <button
    aria-label={CLICK_EVERY_ENTRY_CHECKBOX}
    onClick={() => {
      for (const checkbox of document.querySelectorAll<HTMLElement>(
        '[role="checkbox"]',
      )) {
        checkbox.click();
      }
    }}
    type="button"
  />
);

describe("approving a large selection", () => {
  test("goes out in bounded batches that together name every entry once", async () => {
    const count = TIME_ENTRIES_APPROVAL_BATCH_MAX + 1;
    const ids = Array.from(
      { length: count },
      (_, index) => `entry-${String(index).padStart(3, "0")}`,
    );
    const lastId = ids.at(-1) ?? "";
    resetServer(ids.map((id) => entry(id)));
    await mount("owner", () => (
      <>
        <ClickEveryEntryCheckbox />
        {approvalPage()}
      </>
    ));
    await testing.screen.findByText(`Narrative ${lastId}`);
    server.refusals.set(lastId, "unpriced");

    // Role queries recompute every element's accessible name and visibility,
    // which is slow on hundreds of rows; labels and text find the same nodes.
    expect(testing.screen.getAllByLabelText(SELECT_ENTRY)).toHaveLength(count);
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByLabelText(CLICK_EVERY_ENTRY_CHECKBOX),
      );
    });
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByText(`Approve ${String(count)} selected entries`),
      );
    });

    await testing.waitFor(() => expect(server.approveCalls).toHaveLength(2));
    expect(server.approveCalls.map((batch) => batch.length)).toEqual([
      TIME_ENTRIES_APPROVAL_BATCH_MAX,
      1,
    ]);
    const sent = server.approveCalls.flat();
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent.toSorted()).toEqual(ids);
    expect(server.approveCalls[1]).toEqual([lastId]);

    // Only the refused entry of the second batch carries a message.
    const alert = await testing.screen.findByText(
      messages.billing.approval.refusals.unpriced,
    );
    expect(alert.getAttribute("role")).toBe("alert");
    expect(rowOf(`Narrative ${lastId}`).contains(alert)).toBe(true);
    await testing.waitFor(() =>
      expect(
        testing.screen.getByText(`Narrative ${ids[0] ?? ""}`),
      ).toBeTruthy(),
    );
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });
});

describe("lists longer than one page", () => {
  // Time is reviewed once submitted; expenses are still approved from draft.
  const reviewedStatus = (list: ListRequest["list"]) =>
    list === "time-entries" ? "submitted" : "draft";
  const cursorsSent = (list: ListRequest["list"]) =>
    server.listRequests
      .filter(
        (request) =>
          request.list === list && request.status === reviewedStatus(list),
      )
      .map((request) => request.cursor);

  test("a submitted entry on the second page of time can be approved", async () => {
    resetServer([entry("entry-first"), entry("entry-second")]);
    server.pageSize = 1;
    await mount("owner", approvalPage);

    await testing.waitFor(() =>
      expect(
        testing
          .within(rowOf("Narrative entry-second"))
          .getByRole("button", { name: messages.billing.approve }),
      ).toBeTruthy(),
    );
    expect(testing.screen.getByText("Narrative entry-first")).toBeTruthy();
    const [issued] = server.cursors.keys();
    if (issued === undefined) {
      throw new Error("expected the server to issue a cursor");
    }
    expect(cursorsSent("time-entries")).toEqual([null, issued]);
  });

  test("a draft expense on the second page can be approved", async () => {
    resetServer([], [expense("expense-first"), expense("expense-second")]);
    server.pageSize = 1;
    await mount("owner", approvalPage);

    await testing.waitFor(() =>
      expect(
        testing
          .within(rowOf("Expense expense-second"))
          .getByRole("button", { name: messages.billing.approve }),
      ).toBeTruthy(),
    );
    expect(testing.screen.getByText("Expense expense-first")).toBeTruthy();
    const [issued] = server.cursors.keys();
    if (issued === undefined) {
      throw new Error("expected the server to issue a cursor");
    }
    expect(cursorsSent("expenses")).toEqual([null, issued]);
  });
});

describe("the tabs of a matter's time", () => {
  const { approval, expenses } = {
    approval: messages.billing.approval,
    expenses: messages.common.expenses,
  };
  test.each([
    {
      who: "an owner",
      role: "owner",
      seed: undefined,
      tabs: [approval.myTime, expenses, approval.title],
    },
    {
      who: "a member who leads the matter and reads its billing",
      role: "member",
      seed: seedLead({ billingAccess: true, lead: USER }),
      tabs: [approval.myTime, expenses, approval.title],
    },
    {
      who: "a member who reads its billing",
      role: "member",
      seed: seedLead({ billingAccess: true, lead: "lead-1" }),
      tabs: [approval.myTime, expenses],
    },
    {
      who: "a member without billing",
      role: "member",
      seed: seedLead({ billingAccess: false, lead: USER }),
      tabs: [],
    },
  ] as const)("$who gets those they may open", async ({ role, seed, tabs }) => {
    resetServer([]);
    await mount(
      role,
      () => (
        <>
          <p>{WORKSPACE}</p>
          <MatterTimeTabs active="personal" workspaceId={WORKSPACE} />
        </>
      ),
      seed,
    );
    await testing.screen.findByText(WORKSPACE);
    await testing.waitFor(() =>
      expect(
        testing.screen.queryAllByRole("tab").map((tab) => tab.textContent),
      ).toEqual([...tabs]),
    );
  });
});

describe("invoice composer with nothing approved", () => {
  for (const [pending, label] of [
    [1, "Review 1 waiting item"],
    [3, "Review 3 waiting items"],
  ] as const) {
    test(`links to the approval queue with ${pending} pending`, async () => {
      resetServer([]);
      await mount("owner", () => (
        <Suspense fallback={null}>
          <ComposerFromPrefill pending={pending} />
        </Suspense>
      ));

      const link = await testing.screen.findByRole("link", { name: label });
      expect(link.getAttribute("href")).toBe(
        `/workspaces/${WORKSPACE}/timesheets?view=approvals`,
      );
    });
  }

  const composerPage = () => (
    <Suspense fallback={null}>
      <ComposerWithPendingCount />
    </Suspense>
  );
  const approvalLinks = () =>
    testing.screen.queryAllByRole("link").flatMap((link) => {
      const href = link.getAttribute("href") ?? "";
      return href.includes("view=approvals") ? [link.textContent] : [];
    });

  test("tells the matter lead about its draft expenses without reading its time", async () => {
    resetServer(
      [entry("entry-a")],
      [expense("expense-a"), expense("expense-b")],
    );
    await mount(
      "member",
      composerPage,
      seedLead({ billingAccess: true, lead: USER }),
    );
    await testing.waitFor(() => expect(approvalLinks()).toHaveLength(1));
    expect(approvalLinks().at(0)).toContain("2");
    expect(server.listReads).toBe(0);
  });

  test("tells an approver about time and expenses together", async () => {
    resetServer([entry("entry-a")], [expense("expense-a")]);
    await mount("owner", composerPage);
    await testing.waitFor(() =>
      expect(approvalLinks().at(0) ?? "").toContain("2"),
    );
  });

  test("tells a member who does not lead the matter nothing", async () => {
    resetServer([entry("entry-a")], [expense("expense-a")]);
    await mount(
      "member",
      composerPage,
      seedLead({ billingAccess: true, lead: "lead-1" }),
    );
    await testing.screen.findByText(
      messages.billing.invoiceComposer.nothingToBill,
    );
    expect(approvalLinks()).toEqual([]);
    expect(server.listRequests).toEqual([]);
  });

  test("links to the timesheet when nothing awaits approval", async () => {
    resetServer([]);
    await mount("owner", () => (
      <Suspense fallback={null}>
        <ComposerFromPrefill pending={0} />
      </Suspense>
    ));

    const link = await testing.screen.findByRole("link", {
      name: messages.billing.timeAndExpenses,
    });
    expect(link.getAttribute("href")).toBe(
      `/workspaces/${WORKSPACE}/timesheets`,
    );
  });
});

const CHANGED_AT = "2026-10-09T10:00:00.000Z";

const readAgain = async (client: Client) =>
  await testing.act(async () => {
    await client.invalidateQueries();
  });

describe("an entry that changes while its return is written", () => {
  test.each([BILLING_STATUS.SUBMITTED, BILLING_STATUS.APPROVED])(
    "keeps the reason, says what it was and is, and goes back in one press as it stands, now %s",
    async (status) => {
      resetServer([entry("entry-a"), entry("entry-b")]);
      const client = await mount("owner", approvalPage);
      await testing.screen.findByText("Narrative entry-a");
      const row = () => rowOf("Narrative entry-a");
      await chooseIn(row(), messages.billing.approval.return);
      await typeReturnComment(row(), "Name the hearing");

      server.entries.set(
        "entry-a",
        entry("entry-a", {
          billedMinutes: 480,
          durationMinutes: 480,
          status,
          updatedAt: CHANGED_AT,
        }),
      );
      await readAgain(client);

      // Read anew each time: an approved entry stands in another part.
      const notice = await testing.waitFor(() =>
        testing.within(row()).getByRole("status"),
      );
      expect(notice.textContent).toContain(
        messages.billing.approval.entryChanged,
      );
      expect(notice.textContent).toContain("1 hr 30 min to 8 hr");
      expect(testing.screen.getByDisplayValue("Name the hearing")).toBeTruthy();
      expect(server.returnCalls).toEqual([]);
      await clickIn(row(), messages.billing.approval.return);
      await testing.waitFor(() =>
        expect(server.returnCalls).toMatchObject([
          {
            ids: ["entry-a"],
            comment: "Name the hearing",
            expectedVersions: [{ id: "entry-a", updatedAt: CHANGED_AT }],
          },
        ]),
      );
    },
  );

  const beginReturn = async () => {
    resetServer([entry("entry-a"), entry("entry-b")]);
    const client = await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await chooseIn(
      rowOf("Narrative entry-a"),
      messages.billing.approval.return,
    );
    await typeReturnComment(rowOf("Narrative entry-a"), "Name the hearing");
    return client;
  };
  const inRow = () => testing.within(rowOf("Narrative entry-a"));

  test("asks one question at a time, and gives the row back when cancelled", async () => {
    await beginReturn();
    expect(
      inRow()
        .getAllByRole("button")
        .map(({ textContent }) => textContent),
    ).toEqual([messages.common.cancel, messages.billing.approval.return]);
    expect(inRow().queryByRole("checkbox")).toBeNull();
    // The entry beside it stays as it was.
    expect(
      testing
        .within(rowOf("Narrative entry-b"))
        .getByRole("button", { name: messages.billing.approve }),
    ).toBeTruthy();

    await clickIn(rowOf("Narrative entry-a"), messages.common.cancel);
    expect(inRow().queryByRole("textbox")).toBeNull();
    expect(inRow().getByRole("checkbox")).toBeTruthy();
    expect(
      inRow().getByRole("button", { name: messages.billing.approve }),
    ).toBeTruthy();
    expect(server.returnCalls).toEqual([]);
  });

  test("the list's button leaves an entry alone whose return is being written", async () => {
    await beginReturn();
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", {
          name: /^Approve(?: all)? \d+ entr/u,
        }),
      );
    });
    await testing.waitFor(() => expect(server.approveCalls).toHaveLength(1));
    expect(server.approveCalls).toEqual([["entry-b"]]);
    expect(testing.screen.getByDisplayValue("Name the hearing")).toBeTruthy();
    // Nothing else waits, so the list offers no approval of its own.
    await testing.waitFor(() =>
      expect(
        testing.screen.queryByRole("button", {
          name: /^Approve(?: all)? \d+ entr/u,
        }) === null,
      ).toBe(true),
    );
  });

  test("beginning a return takes the entry out of the checked ones", async () => {
    resetServer([entry("entry-a"), entry("entry-b")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    for (const id of ["entry-a", "entry-b"]) {
      await testing.act(async () => {
        testing.fireEvent.click(
          testing.within(rowOf(`Narrative ${id}`)).getByRole("checkbox", {
            name: SELECT_ENTRY,
          }),
        );
      });
    }
    await chooseIn(
      rowOf("Narrative entry-a"),
      messages.billing.approval.return,
    );
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", { name: /^Approve 1 selected/u }),
      );
    });
    await testing.waitFor(() =>
      expect(server.approveCalls).toEqual([["entry-b"]]),
    );
  });

  test("a press that began on another version sends nothing", async () => {
    const client = await beginReturn();
    const send = () =>
      inRow().getByRole("button", { name: messages.billing.approval.return });
    await testing.act(async () => {
      testing.fireEvent.pointerDown(send());
    });
    server.entries.set(
      "entry-a",
      entry("entry-a", { durationMinutes: 120, updatedAt: CHANGED_AT }),
    );
    await readAgain(client);
    await testing.waitFor(() =>
      expect(inRow().getByRole("status")).toBeTruthy(),
    );
    await testing.act(async () => {
      testing.fireEvent.click(send());
    });
    expect(server.returnCalls).toEqual([]);

    // The next press is about what the row shows now.
    await testing.act(async () => {
      testing.fireEvent.pointerDown(send());
      testing.fireEvent.click(send());
    });
    await testing.waitFor(() =>
      expect(server.returnCalls).toMatchObject([
        { expectedVersions: [{ id: "entry-a", updatedAt: CHANGED_AT }] },
      ]),
    );
  });

  test("a change after the press is refused, and says what the entry was at first", async () => {
    const client = await beginReturn();
    server.entries.set(
      "entry-a",
      entry("entry-a", { durationMinutes: 120, updatedAt: CHANGED_AT }),
    );
    await readAgain(client);
    await testing.waitFor(() =>
      expect(inRow().getByRole("status").textContent).toContain(
        "1 hr 30 min to 2 hr",
      ),
    );
    // Someone writes once more before the press arrives.
    const later = "2026-10-09T11:00:00.000Z";
    server.entries.set(
      "entry-a",
      entry("entry-a", { durationMinutes: 180, updatedAt: later }),
    );
    server.refusals.set("entry-a", "version_conflict");
    await clickIn(rowOf("Narrative entry-a"), messages.billing.approval.return);
    await testing.waitFor(() =>
      expect(server.returnCalls).toMatchObject([
        { expectedVersions: [{ id: "entry-a", updatedAt: CHANGED_AT }] },
      ]),
    );
    await readAgain(client);
    await testing.waitFor(() =>
      expect(inRow().getByRole("status").textContent).toContain(
        "1 hr 30 min to 3 hr",
      ),
    );
    // Said once: the refusal was about the version before this one.
    expect(inRow().queryByRole("alert")).toBeNull();
    expect(testing.screen.getByDisplayValue("Name the hearing")).toBeTruthy();
  });

  test("a refusal of the version in view is said beside what changed", async () => {
    const client = await beginReturn();
    server.entries.set(
      "entry-a",
      entry("entry-a", { durationMinutes: 120, updatedAt: CHANGED_AT }),
    );
    await readAgain(client);
    await testing.waitFor(() =>
      expect(inRow().getByRole("status")).toBeTruthy(),
    );
    server.refusals.set("entry-a", "time_period_locked");
    await clickIn(rowOf("Narrative entry-a"), messages.billing.approval.return);
    expect((await inRow().findByRole("alert")).textContent).toBe(
      messages.billing.approval.returnRefusals.timePeriodLocked,
    );
    expect(inRow().getByRole("status")).toBeTruthy();
  });
});

describe("the reason for returning checked entries", () => {
  const check = async (id: string) =>
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.within(rowOf(`Narrative ${id}`)).getByRole("checkbox", {
          name: SELECT_ENTRY,
        }),
      );
    });
  const reason = () =>
    testing.screen.getByRole("textbox", {
      name: messages.billing.approval.returnComment,
    });
  const write = async (value: string) =>
    await testing.act(async () => {
      testing.fireEvent.change(reason(), { target: { value } });
    });
  const returnButton = (count: number) =>
    testing.screen.getByRole("button", {
      name: `Return ${String(count)} selected ${count === 1 ? "entry" : "entries"}`,
    });

  test("never reaches entries that came after the one it was begun for", async () => {
    resetServer([entry("entry-a")]);
    const client = await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await check("entry-a");
    await write("Name the hearing");
    server.entries.delete("entry-a");
    await readAgain(client);
    await testing.waitFor(() =>
      expect(testing.screen.queryByText("Narrative entry-a") === null).toBe(
        true,
      ),
    );
    server.entries.set("entry-b", entry("entry-b"));
    server.entries.set("entry-c", entry("entry-c"));
    await readAgain(client);
    await testing.screen.findByText("Narrative entry-b");
    await check("entry-b");

    expect(testing.screen.queryByDisplayValue("Name the hearing")).toBeNull();
    expect(isDisabledControl(returnButton(1))).toBe(true);
    await testing.act(async () => {
      testing.fireEvent.click(returnButton(1));
    });
    expect(server.returnCalls).toEqual([]);
  });

  test("goes with the entry it was begun for, also when written on beside another", async () => {
    resetServer([entry("entry-a"), entry("entry-b")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await check("entry-a");
    await write("Name");
    await check("entry-b");
    await write("Name the hearing");
    expect(isDisabledControl(returnButton(2))).toBe(false);
    await check("entry-a");
    expect(testing.screen.queryByDisplayValue("Name the hearing")).toBeNull();
    expect(isDisabledControl(returnButton(1))).toBe(true);
  });

  test("waits while its entry is unchecked because it changed", async () => {
    resetServer([entry("entry-a"), entry("entry-b")]);
    const client = await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await check("entry-a");
    await write("Name the hearing");
    server.entries.set("entry-a", entry("entry-a", { updatedAt: CHANGED_AT }));
    await readAgain(client);
    await testing.waitFor(() =>
      expect(
        testing.screen.queryByDisplayValue("Name the hearing") === null,
      ).toBe(true),
    );
    await check("entry-a");
    expect(testing.screen.getByDisplayValue("Name the hearing")).toBeTruthy();
    await testing.act(async () => {
      testing.fireEvent.click(returnButton(1));
    });
    await testing.waitFor(() =>
      expect(server.returnCalls).toMatchObject([
        { ids: ["entry-a"], comment: "Name the hearing" },
      ]),
    );
  });
});

describe("one press decides one entry", () => {
  // A browser that counts taps says 2 on the next row too; another says 1.
  // The page outlives a case, so each presses at a place of its own: in any
  // order, no press continues one of another case.
  test.each([
    { second: 2, clientX: 300 },
    { second: 1, clientX: 600 },
  ])(
    "the second press of two, counted $second, never approves the expense that moved up",
    async ({ second, clientX }) => {
      resetServer([], [expense("expense-a"), expense("expense-b")]);
      await mount("owner", approvalPage);
      await testing.screen.findByText("Expense expense-a");
      const waiting = () =>
        testing.screen.getAllByRole("button", {
          name: messages.billing.approve,
        });
      /** A press as a browser reports it, at a time of the page's clock. */
      const press = async (
        at: number,
        init: { clientX: number; clientY: number; detail: number },
      ) => {
        const button = waiting().at(0) ?? panic("Nothing waits for approval");
        const click = testing.createEvent.click(button, init);
        Object.defineProperty(click, "timeStamp", { value: at });
        await testing.act(async () => {
          testing.fireEvent(button, click);
        });
      };
      const start = 10_000;
      const point = { clientX, clientY: 200 };
      await press(start, { ...point, detail: 1 });
      // The request and the refresh are over before the second press lands.
      await testing.waitFor(() => expect(waiting().length).toBe(1));
      await press(start + 300, {
        ...point,
        clientX: clientX + 10,
        detail: second,
      });
      expect(server.expenseCalls).toMatchObject([{ id: "expense-a" }]);

      // Whoever goes down the list at one spot is not held up.
      await press(start + 1500, { ...point, detail: 1 });
      await testing.waitFor(() => expect(server.expenseCalls).toHaveLength(2));
    },
  );

  test("a key press right after another decides", async () => {
    resetServer([], [expense("expense-a"), expense("expense-b")]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Expense expense-a");
    for (const left of [1, 0]) {
      const [button] = testing.screen.getAllByRole("button", {
        name: messages.billing.approve,
      });
      await testing.act(async () => {
        testing.fireEvent.click(button ?? panic("Nothing waits"), {
          detail: 0,
        });
      });
      await testing.waitFor(() =>
        expect(
          testing.screen.queryAllByRole("button", {
            name: messages.billing.approve,
          }).length,
        ).toBe(left),
      );
    }
    expect(server.expenseCalls).toHaveLength(2);
  });

  test("holds for every button of the page", async () => {
    resetServer(
      [
        entry("entry-a"),
        entry("entry-b"),
        entry("entry-c", { status: "approved" }),
      ],
      [expense("expense-a"), expense("expense-b", { status: "approved" })],
    );
    await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    // Every decision is on offer: checked entries, and a return per stage.
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.within(rowOf("Narrative entry-b")).getByRole("checkbox", {
          name: SELECT_ENTRY,
        }),
      );
    });
    for (const narrative of ["Narrative entry-a", "Narrative entry-c"]) {
      await chooseIn(rowOf(narrative), messages.billing.approval.return);
    }
    for (const field of testing.screen.getAllByRole("textbox")) {
      await testing.act(async () => {
        testing.fireEvent.change(field, { target: { value: "Reason" } });
      });
    }
    const decisions = testing.screen
      .getAllByRole("button")
      .filter((button) => button.getAttribute("aria-haspopup") === null)
      .filter(({ textContent }) => textContent !== messages.common.cancel);
    expect(decisions.map(({ textContent }) => textContent).toSorted()).toEqual(
      [
        messages.billing.approve,
        messages.billing.approve,
        "Approve 1 selected entry",
        "Return 1 selected entry",
        messages.billing.approval.return,
        messages.billing.approval.return,
      ].toSorted(),
    );
    for (const button of decisions) {
      expect(isDisabledControl(button)).toBe(false);
      await testing.act(async () => {
        testing.fireEvent.click(button, { detail: 2 });
      });
    }
    expect([
      ...server.approveCalls,
      ...server.returnCalls,
      ...server.expenseCalls,
    ]).toEqual([]);
  });

  test("a double click on an expense's return sends one request", async () => {
    resetServer([], [expense("expense-a", { status: "approved" })]);
    await mount("owner", approvalPage);
    await testing.screen.findByText("Expense expense-a");
    server.holdWrites = true;
    await testing.act(async () => {
      testing.fireEvent.click(
        testing
          .within(rowOf("Expense expense-a"))
          .getByRole("button", { name: /^Actions: /u }),
      );
    });
    const item = await testing.screen.findByRole("menuitem", {
      name: messages.billing.revertToDraft,
    });
    for (const detail of [1, 2]) {
      await testing.act(async () => {
        testing.fireEvent.click(item, { detail });
      });
    }
    expect(server.expenseCalls).toHaveLength(1);
    await releaseHeld(0);
  });
});

test.each([{ left: "expenses" }, { left: "nothing" }] as const)(
  "a choice outlives its section, beside $left, and never turns to the entries that come next",
  async ({ left }) => {
    resetServer(
      [entry("entry-a")],
      left === "expenses" ? [expense("expense-a")] : [],
    );
    const client = await mount("owner", approvalPage);
    await testing.screen.findByText("Narrative entry-a");
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.within(rowOf("Narrative entry-a")).getByRole("checkbox", {
          name: SELECT_ENTRY,
        }),
      );
    });
    // Another reviewer returned it; then two more are handed in.
    server.entries.delete("entry-a");
    await readAgain(client);
    await testing.waitFor(() =>
      expect(testing.screen.queryByText("Narrative entry-a") === null).toBe(
        true,
      ),
    );
    server.entries.set("entry-b", entry("entry-b"));
    server.entries.set("entry-c", entry("entry-c"));
    await readAgain(client);
    await testing.screen.findByText("Narrative entry-b");

    expect(testing.screen.getByRole("status").textContent).toBe(
      messages.billing.approval.choiceLeft,
    );
    expect(
      testing.screen.queryByRole("button", { name: "Approve all 2 entries" }),
    ).toBeNull();
    await testing.act(async () => {
      testing.fireEvent.click(
        testing.screen.getByRole("button", {
          name: "Approve 0 selected entries",
        }),
      );
    });
    expect(server.approveCalls).toEqual([]);
  },
);
