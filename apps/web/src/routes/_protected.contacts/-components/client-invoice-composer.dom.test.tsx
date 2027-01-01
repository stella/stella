import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import { IDEMPOTENCY_IN_PROGRESS_CODE } from "@stll/api-contract/error";
import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import type {
  ClientInvoicePrefill,
  InvoicePrefill,
} from "@/lib/workspaces/queries/invoices";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts/client" });

const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { onlineManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createRootRoute, createRouter, createMemoryHistory, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { useCreateExpense } =
  await import("@/lib/workspaces/mutations/expenses");
const { useCreateTimeEntry } =
  await import("@/lib/workspaces/mutations/time-entries");
const { formatCurrencyAmount } =
  await import("@/components/billing/format-currency");
const { toSafeId } = await import("@/lib/safe-id");

const CLIENT_ID = toSafeId<"contact">("00000000-0000-4000-8000-000000000001");
const FIRST_MATTER_ID = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000002",
);
const LATER_MATTER_ID = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000003",
);
const FIRST_ENTRY_ID = toSafeId<"timeEntry">(
  "00000000-0000-4000-8000-000000000004",
);
const LATER_ENTRY_ID = toSafeId<"timeEntry">(
  "00000000-0000-4000-8000-000000000005",
);
const INVOICE_ID = toSafeId<"invoice">("00000000-0000-4000-8000-000000000006");
const ADDED_ENTRY_ID = toSafeId<"timeEntry">(
  "00000000-0000-4000-8000-000000000008",
);
const LATER_EXPENSE_ID = toSafeId<"expense">(
  "00000000-0000-4000-8000-000000000009",
);
const FIRST_NAME = "Earlier matter";
const LATER_NAME = "Later matter";

const prefill = ({
  entryId,
  dateWorked,
  vatRateBps,
  currency = "EUR",
  billedMinutes = 60,
}: {
  entryId: typeof FIRST_ENTRY_ID;
  dateWorked: string;
  vatRateBps: number;
  currency?: string;
  billedMinutes?: number;
}) =>
  ({
    currency,
    language: "sk",
    invoiceDate: "2025-02-01",
    taxableSupplyDate: dateWorked,
    dueDays: 14,
    dueDaysSource: "default",
    seller: {
      id: toSafeId<"sellerProfile">("00000000-0000-4000-8000-000000000007"),
      legalName: "Invoice seller",
      vatId: "SK1234567890",
      vatPayer: true,
      defaultCurrency: "EUR",
    },
    sellerSource: "default",
    issueBlockers: [],
    clientId: null,
    buyer: {
      buyerName: "Invoice client",
      buyerRegistrationId: null,
      buyerTaxId: null,
      buyerVatId: null,
      buyerAddressLine1: null,
      buyerAddressLine2: null,
      buyerCity: null,
      buyerPostalCode: null,
      buyerCountry: "SK",
    },
    buyerSource: "client",
    vat: { vatTreatment: "domestic_vat", vatRateBps, reason: "domestic_rate" },
    vatRatePeriods: [
      {
        validFrom: "2011-01-01",
        validTo: "2025-01-01",
        rateBps: 2000,
      },
      {
        validFrom: "2025-01-01",
        validTo: null,
        rateBps: 2300,
      },
    ],
    billingMode: "hourly",
    flatFeeAmount: null,
    timeEntries: [
      {
        id: entryId,
        userId: null,
        dateWorked,
        durationMinutes: billedMinutes,
        billedMinutes,
        rateAtEntry: cents(10_000),
        currency,
        narrative: "Legal services",
        invoiceNarrative: null,
        noCharge: false,
        taskCode: null,
        activityCode: null,
        timekeeperName: null,
      },
    ],
    expenses: [],
  }) satisfies InvoicePrefill;

const data = {
  clientId: CLIENT_ID,
  matters: [
    {
      workspaceId: FIRST_MATTER_ID,
      name: FIRST_NAME,
      color: null,
      prefill: prefill({
        entryId: FIRST_ENTRY_ID,
        dateWorked: "2024-12-31",
        vatRateBps: 2000,
      }),
    },
    {
      workspaceId: LATER_MATTER_ID,
      name: LATER_NAME,
      color: null,
      prefill: prefill({
        entryId: LATER_ENTRY_ID,
        dateWorked: "2025-01-01",
        vatRateBps: 2300,
      }),
    },
  ],
} satisfies ClientInvoicePrefill;

// The euro matter holds more unbilled work, so euros are the default.
const mixedCurrencyData = {
  clientId: CLIENT_ID,
  matters: [
    {
      workspaceId: FIRST_MATTER_ID,
      name: FIRST_NAME,
      color: null,
      prefill: prefill({
        entryId: FIRST_ENTRY_ID,
        dateWorked: "2025-01-01",
        vatRateBps: 2300,
        billedMinutes: 120,
      }),
    },
    {
      workspaceId: LATER_MATTER_ID,
      name: LATER_NAME,
      color: null,
      prefill: prefill({
        entryId: LATER_ENTRY_ID,
        dateWorked: "2025-01-01",
        vatRateBps: 2300,
        currency: "CZK",
      }),
    },
  ],
} satisfies ClientInvoicePrefill;

// The euro work after its invoice was saved: the prefill no longer offers it.
const euroBilledData = {
  ...mixedCurrencyData,
  matters: mixedCurrencyData.matters.map((matter) =>
    matter.workspaceId === FIRST_MATTER_ID
      ? { ...matter, prefill: { ...matter.prefill, timeEntries: [] } }
      : matter,
  ),
} satisfies ClientInvoicePrefill;

let served: ClientInvoicePrefill = data;
/** What the prefill serves once an invoice is saved; null keeps it as is. */
let servedAfterSave: ClientInvoicePrefill | null = null;
let prefillReads = 0;
let detailReads = 0;
let detailFails = false;
/** Whether the next prefill reads fail. */
let prefillFails = false;
/** Holds the reply to a save until the test lets it go. */
let holdSave: Promise<null> | undefined;
let holdPrefill: Promise<null> | undefined;
type WorkReply = {
  code: "time_entry_invoiced";
  existingInvoice?: { workspaceId: string; invoiceId: string };
};

/** How the next saves are answered, in order; any later one succeeds. */
const saveReplies: (
  "lost" | "gateway" | "unreadable" | "in-progress" | "refused" | WorkReply
)[] = [];
let activityReads = 0;
const originalFetch = globalThis.fetch;
const requests: Record<string, unknown>[] = [];
const requestKeys: (string | null)[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/ai-activity")) {
      activityReads += 1;
    }
    if (
      request.method === "GET" &&
      path.endsWith(`/client-invoices/${CLIENT_ID}/prefill`)
    ) {
      prefillReads += 1;
      await holdPrefill;
      return prefillFails
        ? Response.json({ message: "Unavailable" }, { status: 500 })
        : Response.json(served);
    }
    if (
      request.method === "PUT" &&
      (path.endsWith(`/time-entries/${FIRST_MATTER_ID}`) ||
        path.endsWith(`/expenses/${FIRST_MATTER_ID}`))
    ) {
      served = servedAfterSave ?? served;
      return Response.json({ id: FIRST_ENTRY_ID });
    }
    if (
      request.method === "PUT" &&
      path.endsWith(`/client-invoices/${CLIENT_ID}`)
    ) {
      const body = v.parse(
        v.record(v.string(), v.unknown()),
        await request.json(),
      );
      requests.push(body);
      requestKeys.push(request.headers.get("Idempotency-Key"));
      await holdSave;
      served = servedAfterSave ?? served;
      const reply = saveReplies.shift();
      if (typeof reply === "object") {
        return Response.json(
          { message: "Already billed", ...reply },
          { status: 409 },
        );
      }
      switch (reply) {
        case "lost":
          throw new TypeError("Failed to fetch");
        case "gateway":
          return new Response("Bad gateway", { status: 502 });
        case "unreadable":
          return new Response("{", {
            headers: { "Content-Type": "application/json" },
          });
        case "in-progress":
          return Response.json(
            { code: IDEMPOTENCY_IN_PROGRESS_CODE, message: "Still running" },
            { status: 409 },
          );
        case "refused":
          return Response.json({ message: "Already billed" }, { status: 400 });
        case undefined:
          break;
        default:
          reply satisfies never;
      }
      return Response.json({
        id: INVOICE_ID,
        invoiceNumber: null,
        totalAmount: body["expectedTotalAmount"],
        workspaceId: FIRST_MATTER_ID,
      });
    }
    if (request.method === "GET" && path.endsWith(`/${INVOICE_ID}`)) {
      detailReads += 1;
      if (detailFails) {
        throw new TypeError("Connection lost while reading the invoice");
      }
      return Response.json({
        id: INVOICE_ID,
        status: "draft",
        invoiceNumber: null,
        totalAmount: requests.at(-1)?.["expectedTotalAmount"],
        currency: requests.at(-1)?.["currency"],
        dueDate: "2025-02-15",
      });
    }
    return panic("Unexpected client invoice fixture request", {
      method: request.method,
      path,
    });
  },
  { preconnect: () => undefined },
);

const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { INVOICE_PREFILL_PERMISSION } =
  await import("@/lib/organization/permissions/permission-grant");
const { ClientInvoiceComposer } = await import("./client-invoice-composer");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  requests.length = 0;
  activityReads = 0;
  requestKeys.length = 0;
  saveReplies.length = 0;
  served = data;
  servedAfterSave = null;
  prefillReads = 0;
  detailReads = 0;
  detailFails = false;
  prefillFails = false;
  holdSave = undefined;
  holdPrefill = undefined;
  onlineManager.setOnline(true);
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const MEMBER = {
  id: MEMBER_SESSION.user.id,
  activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
  email: "member@example.test",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const SAVE_TIME = "save-time";
const SAVE_EXPENSE = "save-expense";

/** The saves a person can make from the app while the sheet is open. */
const SavesBesideComposer = () => {
  const createTimeEntry = useCreateTimeEntry();
  const createExpense = useCreateExpense();
  return (
    <>
      <button
        onClick={() =>
          createTimeEntry.mutate({
            workspaceId: FIRST_MATTER_ID,
            dateWorked: "2024-12-31",
            timezoneId: "UTC",
            durationMinutes: 60,
            narrative: "Legal services",
          })
        }
        data-testid={SAVE_TIME}
        type="button"
      />
      <button
        onClick={() =>
          createExpense.mutate({
            workspaceId: FIRST_MATTER_ID,
            matterId: FIRST_MATTER_ID,
            dateIncurred: "2024-12-31",
            timezoneId: "UTC",
            money: { amount: 1000, currency: "EUR" },
            category: "other",
            description: "Court fee",
          })
        }
        data-testid={SAVE_EXPENSE}
        type="button"
      />
    </>
  );
};

const newClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  return client;
};

const mount = async (client = newClient()) => {
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: MEMBER.activeOrganizationId,
      userId: MEMBER.id,
    }),
    { timeZone: "UTC" },
  );
  const root = createRootRoute({
    component: () => (
      <ClientInvoiceComposer
        grant={ownerGrant(INVOICE_PREFILL_PERMISSION)}
        clientId={CLIENT_ID}
        clientName="Invoice client"
        open
        onOpenChange={() => undefined}
      />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await router.load();
  await act(async () => {
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <PendingTextIntlScope formattingLocale="en">
              <AuthenticatedUserProvider user={MEMBER}>
                <RouterProvider router={router} />
                <SavesBesideComposer />
              </AuthenticatedUserProvider>
            </PendingTextIntlScope>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
};

const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
};

const expectSubtotal = (name: string, amount: number) => {
  const section =
    screen.getByRole("heading", { name }).closest("section") ??
    panic("Missing matter section");
  expect(
    within(section).getByText(formatCurrencyAmount(amount, "EUR"), {
      exact: true,
    }),
  ).toBeDefined();
};

const expectRowNetAmount = (name: string, amount: number) => {
  const section =
    screen.getByRole("heading", { name }).closest("section") ??
    panic("Missing matter section");
  const table = within(section).getByRole("table");
  const amountHeader = within(table).getByRole("columnheader", {
    name: messages.billing.amount,
  });
  const amountColumn = within(table)
    .getAllByRole("columnheader")
    .indexOf(amountHeader);
  const row =
    within(table).getByText("Legal services").closest("tr") ??
    panic("Missing entry row");
  const amountCell =
    within(row).getAllByRole("cell").at(amountColumn) ??
    panic("Missing entry amount cell");
  expect(amountCell.textContent).toBe(formatCurrencyAmount(amount, "EUR"));
};

test.each([
  {
    excludeLater: false,
    supplyDate: "2025-01-01",
    dateLabel: "Jan 1, 2025",
    total: 24_600,
  },
  {
    excludeLater: true,
    supplyDate: "2024-12-31",
    dateLabel: "Dec 31, 2024",
    total: 12_000,
  },
])(
  "combined selected work determines supply date and VAT: excludeLater=$excludeLater",
  async ({ excludeLater, supplyDate, dateLabel, total }) => {
    await mount();
    await screen.findByRole("heading", { name: LATER_NAME });
    // Even the earlier matter uses the combined supply date's rate.
    expectSubtotal(FIRST_NAME, 12_300);
    expectSubtotal(LATER_NAME, 12_300);
    expectRowNetAmount(FIRST_NAME, 10_000);
    expectRowNetAmount(LATER_NAME, 10_000);
    if (excludeLater) {
      await act(async () => {
        fireEvent.click(
          screen.getByRole("checkbox", {
            name: messages.billing.clientComposer.includeMatter.replace(
              "{matterName}",
              () => LATER_NAME,
            ),
          }),
        );
      });
      expectSubtotal(FIRST_NAME, 12_000);
      expectSubtotal(LATER_NAME, 0);
    }
    // Entry rows show recorded net amounts, including an excluded row.
    expectRowNetAmount(FIRST_NAME, 10_000);
    expectRowNetAmount(LATER_NAME, 10_000);
    await click(messages.billing.invoiceComposer.continueToDetails);
    expect(screen.getByText(dateLabel)).toBeDefined();
    await click(messages.billing.invoiceComposer.continueToIssue);
    await click(messages.billing.invoiceComposer.saveDraft);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests.at(0)).toMatchObject({
      taxableSupplyDate: supplyDate,
      expectedTotalAmount: total,
      matters: excludeLater
        ? [
            {
              workspaceId: FIRST_MATTER_ID,
              timeEntryIds: [FIRST_ENTRY_ID],
              expenseIds: [],
            },
          ]
        : [
            {
              workspaceId: FIRST_MATTER_ID,
              timeEntryIds: [FIRST_ENTRY_ID],
              expenseIds: [],
            },
            {
              workspaceId: LATER_MATTER_ID,
              timeEntryIds: [LATER_ENTRY_ID],
              expenseIds: [],
            },
          ],
    });
    await screen.findByRole("heading", {
      name: messages.billing.invoiceComposer.draftSavedTitle,
    });
  },
);

const chooseKoruna = async () => {
  await act(async () => {
    fireEvent.mouseDown(
      screen.getByRole("combobox", { name: messages.common.currency }),
      { button: 0 },
    );
  });
  const czk = await screen.findByRole("option", { name: "CZK" });
  await act(async () => {
    fireEvent.pointerDown(czk, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(czk, { button: 0, pointerType: "mouse" });
    fireEvent.click(czk, { button: 0, detail: 1 });
  });
  await screen.findByRole("heading", { name: LATER_NAME });
};

test("restoring a whole matter restores its month and total without selecting AI activity for a single matter", async () => {
  await mount();
  const copy = messages.billing.invoiceComposer;
  const checkbox = await screen.findByRole("checkbox", {
    name: messages.billing.clientComposer.includeMatter.replace(
      "{matterName}",
      () => LATER_NAME,
    ),
  });
  const toggle = async () => {
    await act(async () => {
      fireEvent.click(checkbox);
    });
  };
  expectSubtotal(LATER_NAME, 12_300);
  await toggle();
  expectSubtotal(FIRST_NAME, 12_000);
  expectSubtotal(LATER_NAME, 0);
  await toggle();
  expectSubtotal(FIRST_NAME, 12_300);
  expectSubtotal(LATER_NAME, 12_300);
  expect(screen.queryByRole("switch", { name: copy.aiNote.title })).toBeNull();
  await click(copy.continueToDetails);
  expect(screen.getByText("Jan 1, 2025")).toBeDefined();
  await click(copy.continueToIssue);
  expect(screen.queryByRole("switch", { name: copy.aiNote.title })).toBeNull();
  await click(copy.saveDraft);
  await screen.findByRole("heading", { name: copy.draftSavedTitle });
  expect(requests).toHaveLength(1);
  expect(requests.at(0)).toMatchObject({
    taxableSupplyDate: "2025-01-01",
    expectedTotalAmount: 24_600,
    matters: [
      { workspaceId: FIRST_MATTER_ID, timeEntryIds: [FIRST_ENTRY_ID] },
      { workspaceId: LATER_MATTER_ID, timeEntryIds: [LATER_ENTRY_ID] },
    ],
  });
  expect(requests.at(0)).not.toHaveProperty("notes");
  expect(activityReads).toBe(0);
});

test("work in two currencies bills only the chosen currency's matters", async () => {
  served = mixedCurrencyData;
  await mount();
  const currency = await screen.findByRole("combobox", {
    name: messages.common.currency,
  });
  // Euros hold more unbilled work, so the composer opens on them.
  expect(currency.textContent).toBe("EUR");
  expect(screen.getByRole("heading", { name: FIRST_NAME })).toBeDefined();
  expect(screen.queryByRole("heading", { name: LATER_NAME })).toBeNull();
  await chooseKoruna();
  expect(screen.queryByRole("heading", { name: FIRST_NAME })).toBeNull();
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.billing.invoiceComposer.saveDraft);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests.at(0)).toMatchObject({
    currency: "CZK",
    // One hour at 100.00 plus 23 % VAT.
    expectedTotalAmount: 12_300,
  });
  expect(requests.at(0)?.["matters"]).toEqual([
    {
      workspaceId: LATER_MATTER_ID,
      timeEntryIds: [LATER_ENTRY_ID],
      expenseIds: [],
    },
  ]);
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
});

// Every matter's work after its invoice was saved: nothing is left to bill.
const allBilledData = {
  ...data,
  matters: data.matters.map((matter) => ({
    ...matter,
    prefill: { ...matter.prefill, timeEntries: [] },
  })),
} satisfies ClientInvoicePrefill;

test.each([
  {
    name: "mixed currencies",
    before: mixedCurrencyData,
    after: euroBilledData,
    expectNext: async () => {
      // Only koruna work remains: no currency is left to choose.
      await screen.findByRole("heading", { name: LATER_NAME });
      expect(screen.queryByRole("heading", { name: FIRST_NAME })).toBeNull();
      expect(
        screen.queryByRole("combobox", { name: messages.common.currency }),
      ).toBeNull();
    },
  },
  {
    name: "one currency, fully billed",
    before: data,
    after: allBilledData,
    expectNext: async () => {
      await screen.findByText(messages.billing.invoiceComposer.nothingToBill);
      expect(screen.queryByRole("heading", { name: FIRST_NAME })).toBeNull();
    },
  },
])(
  "the saved confirmation outlasts the refreshed prefill: $name",
  async ({ before, after, expectNext }) => {
    served = before;
    servedAfterSave = after;
    await mount();
    await screen.findByRole("heading", { name: FIRST_NAME });
    expect(prefillReads).toBe(1);
    await click(messages.billing.invoiceComposer.continueToDetails);
    await click(messages.billing.invoiceComposer.continueToIssue);
    await click(messages.billing.invoiceComposer.saveDraft);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests.at(0)).toMatchObject({ currency: "EUR" });
    // Saving invalidates the client's prefill; wait until the refetch that
    // no longer offers the billed work has landed.
    await waitFor(() => expect(prefillReads).toBe(2));
    await waitFor(() => expect(clients.at(0)?.isFetching()).toBe(0));
    expect(
      screen.getByRole("heading", {
        name: messages.billing.invoiceComposer.draftSavedTitle,
      }),
    ).toBeDefined();
    expect(
      screen
        .getByRole("link", {
          name: messages.billing.invoiceComposer.openInvoice,
        })
        .getAttribute("href"),
    ).toBe(`/workspaces/${FIRST_MATTER_ID}/invoices/${INVOICE_ID}`);
    expect(screen.queryByRole("heading", { name: FIRST_NAME })).toBeNull();
    // The next invoice starts from what the refreshed prefill offers.
    await click(messages.billing.invoices.createInvoice);
    await expectNext();
  },
);

// The first matter's hour became two while the sheet was open.
const moreWorkData = {
  ...data,
  matters: data.matters.map((matter) =>
    matter.workspaceId === FIRST_MATTER_ID
      ? {
          ...matter,
          prefill: prefill({
            entryId: FIRST_ENTRY_ID,
            dateWorked: "2024-12-31",
            vatRateBps: 2000,
            billedMinutes: 120,
          }),
        }
      : matter,
  ),
} satisfies ClientInvoicePrefill;

test.each([SAVE_TIME, SAVE_EXPENSE])(
  "the open composer shows the client's work after a save elsewhere: %s",
  async (save) => {
    servedAfterSave = moreWorkData;
    await mount();
    await screen.findByRole("heading", { name: FIRST_NAME });
    expectRowNetAmount(FIRST_NAME, 10_000);
    const button = screen.getByTestId(save);
    await act(async () => {
      fireEvent.click(button);
    });
    await waitFor(() => expectRowNetAmount(FIRST_NAME, 20_000));
    expect(prefillReads).toBe(2);
  },
);

test("a failed refresh keeps the invoice being prepared and says so", async () => {
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await click(messages.billing.invoiceComposer.continueToDetails);
  prefillFails = true;
  const button = screen.getByTestId(SAVE_TIME);
  await act(async () => {
    fireEvent.click(button);
  });
  await screen.findByRole("button", { name: messages.common.retry });
  expect(
    screen.getByRole("button", {
      name: messages.billing.invoiceComposer.continueToIssue,
    }),
  ).toBeDefined();
});

const saveElsewhere = async (save: string) => {
  const button = screen.getByTestId(save);
  await act(async () => {
    fireEvent.click(button);
  });
};

/** Changes the invoice date from Feb 1 to Feb 12, 2025 by hand. */
const pickInvoiceDate = async () => {
  expect(
    screen.getByRole("textbox", {
      name: messages.billing.invoices.invoiceDate,
    }),
  ).toHaveProperty("value", "February 1, 2025");
  await click(messages.billing.invoices.invoiceDate);
  const day = await screen.findByRole("gridcell", { name: /12/u });
  await act(async () => {
    fireEvent.click(day);
  });
};

const includeBoxes = () =>
  screen
    .queryAllByRole("checkbox", {
      name: messages.billing.invoiceComposer.include,
    })
    .map((box) => box.getAttribute("aria-checked"));

// An expense saved elsewhere makes koruna the currency with the most work.
const korunaLargerData = {
  ...mixedCurrencyData,
  matters: mixedCurrencyData.matters.map((matter) =>
    matter.workspaceId === LATER_MATTER_ID
      ? {
          ...matter,
          prefill: {
            ...matter.prefill,
            expenses: [
              {
                id: LATER_EXPENSE_ID,
                dateIncurred: "2025-01-02",
                amount: cents(900_000),
                markup: 0,
                currency: "CZK",
                category: "other",
                description: "Court fee",
                invoiceDescription: null,
              },
            ],
          },
        }
      : matter,
  ),
} satisfies ClientInvoicePrefill;

test("the currency and the details typed stay when other work grows larger", async () => {
  served = mixedCurrencyData;
  servedAfterSave = korunaLargerData;
  await mount();
  const currency = await screen.findByRole("combobox", {
    name: messages.common.currency,
  });
  expect(currency.textContent).toBe("EUR");
  await click(messages.billing.invoiceComposer.continueToDetails);
  await pickInvoiceDate();
  await saveElsewhere(SAVE_EXPENSE);
  await waitFor(() => expect(prefillReads).toBe(2));
  await waitFor(() => expect(clients.at(0)?.isFetching()).toBe(0));
  expect(currency.textContent).toBe("EUR");
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.billing.invoiceComposer.saveDraft);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests.at(0)).toMatchObject({
    currency: "EUR",
    invoiceDate: "2025-02-12",
    // Two hours at 100.00 plus 23 % VAT.
    expectedTotalAmount: 24_600,
    matters: [
      {
        workspaceId: FIRST_MATTER_ID,
        timeEntryIds: [FIRST_ENTRY_ID],
        expenseIds: [],
      },
    ],
  });
});

/** Closes the sheet; what it had read is dropped with it. */
const closeSheet = async (client: InstanceType<typeof QueryClient>) => {
  await act(async () => cleanup());
  await waitFor(() =>
    expect(
      client.getQueryCache().findAll({ queryKey: ["client-invoices"] }),
    ).toHaveLength(0),
  );
};

const withAddedTime = (work: ClientInvoicePrefill) => {
  const entry =
    data.matters.at(0)?.prefill.timeEntries.at(0) ?? panic("Missing entry");
  return {
    ...work,
    matters: work.matters.map((matter) =>
      matter.workspaceId === FIRST_MATTER_ID
        ? {
            ...matter,
            prefill: {
              ...matter.prefill,
              timeEntries: [
                ...matter.prefill.timeEntries,
                { ...entry, id: ADDED_ENTRY_ID },
              ],
            },
          }
        : matter,
    ),
  };
};

test("reopening bills the work recorded while the sheet was closed", async () => {
  const client = newClient();
  await mount(client);
  await screen.findByRole("heading", { name: FIRST_NAME });
  await closeSheet(client);
  served = withAddedTime(data);
  await mount(client);
  await waitFor(() => expect(includeBoxes()).toHaveLength(3));
  expect(includeBoxes()).toEqual(["true", "true", "true"]);
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.billing.invoiceComposer.saveDraft);
  await waitFor(() => expect(requests).toHaveLength(1));
  // Three hours at 100.00 plus the combined supply date's 23 % VAT.
  expect(requests.at(0)).toMatchObject({
    expectedTotalAmount: 36_900,
    matters: [
      {
        workspaceId: FIRST_MATTER_ID,
        timeEntryIds: [FIRST_ENTRY_ID, ADDED_ENTRY_ID],
        expenseIds: [],
      },
      {
        workspaceId: LATER_MATTER_ID,
        timeEntryIds: [LATER_ENTRY_ID],
        expenseIds: [],
      },
    ],
  });
});

test("reopening offline says so and shows nothing read before", async () => {
  served = mixedCurrencyData;
  const client = newClient();
  await mount(client);
  await screen.findByRole("heading", { name: FIRST_NAME });
  await closeSheet(client);
  onlineManager.setOnline(false);
  await mount(client);
  await screen.findByText(messages.common.networkError);
  expect(
    screen.queryByRole("combobox", { name: messages.common.currency }),
  ).toBeNull();
  expect(screen.queryByRole("heading", { name: FIRST_NAME })).toBeNull();
  await act(async () => onlineManager.setOnline(true));
  await screen.findByRole("heading", { name: FIRST_NAME });
});

test("an invoice being saved stays on screen when its work is refreshed away", async () => {
  const reply = Promise.withResolvers<null>();
  holdSave = reply.promise;
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.billing.invoiceComposer.saveDraft);
  await waitFor(() => expect(requests).toHaveLength(1));
  servedAfterSave = allBilledData;
  await saveElsewhere(SAVE_TIME);
  await waitFor(() => expect(prefillReads).toBe(2));
  await waitFor(() => expect(clients.at(0)?.isFetching()).toBe(0));
  expect(
    screen.queryByText(messages.billing.invoiceComposer.nothingToBill),
  ).toBeNull();
  expect(
    screen.getByRole("heading", {
      name: formatCurrencyAmount(24_600, "EUR"),
    }),
  ).toBeDefined();
  await act(async () => reply.resolve(null));
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
});

test("period and currency are locked while the invoice is being saved", async () => {
  served = mixedCurrencyData;
  const reply = Promise.withResolvers<null>();
  holdSave = reply.promise;
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  const name = messages.billing.clientComposer.periodStart;
  const period = () => screen.getByRole("button", { name });
  const typed = () => screen.getByRole("textbox", { name });
  const isLocked = (control: HTMLElement) => isDisabledControl(control);
  const currency = () =>
    screen.getByRole("combobox", { name: messages.common.currency });
  expect([typed(), period(), currency()].map(isLocked)).toEqual([
    false,
    false,
    false,
  ]);
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.billing.invoiceComposer.saveDraft);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect([typed(), period(), currency()].map(isLocked)).toEqual([
    true,
    true,
    true,
  ]);
  await act(async () => {
    fireEvent.click(period());
  });
  expect(screen.queryByRole("gridcell")).toBeNull();
  expect(prefillReads).toBe(1);
  await act(async () => reply.resolve(null));
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
});

/** Sends the invoice and waits until its reply and the refresh have landed. */
const saveDraft = async (attempt: number) => {
  await click(messages.billing.invoiceComposer.saveDraft);
  await waitFor(() => expect(requests).toHaveLength(attempt));
  await waitFor(() => {
    expect(clients.at(0)?.isMutating()).toBe(0);
    expect(clients.at(0)?.isFetching()).toBe(0);
  });
};

const openIssueStep = async () => {
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
};

const toggleLaterMatter = async () => {
  await act(async () => {
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: messages.billing.clientComposer.includeMatter.replace(
          "{matterName}",
          () => LATER_NAME,
        ),
      }),
    );
  });
};

test("refreshing the saved client draft reads it after its work leaves the selection", async () => {
  servedAfterSave = allBilledData;
  detailFails = true;
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  await saveDraft(1);

  const copy = messages.billing.invoiceComposer;
  const heading = await screen.findByRole("heading", {
    name: copy.draftSavedTitle,
  });
  expect(prefillReads).toBe(2);
  expect(detailReads).toBe(1);
  expect(screen.queryByRole("button", { name: copy.saveDraft })).toBeNull();
  expect(
    screen.getByRole("link", { name: copy.openInvoice }).getAttribute("href"),
  ).toBe(`/workspaces/${FIRST_MATTER_ID}/invoices/${INVOICE_ID}`);

  detailFails = false;
  await click(messages.common.refresh);
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: messages.common.refresh }) === null,
    ).toBe(true),
  );
  expect(screen.getByRole("heading", { name: copy.draftSavedTitle })).toBe(
    heading,
  );
  expect(detailReads).toBe(2);
  expect(prefillReads).toBe(2);
  expect(requests).toHaveLength(1);
});

test("after a lost reply the chosen work stays and is sent again as the same request", async () => {
  servedAfterSave = allBilledData;
  saveReplies.push("lost", "in-progress");
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await toggleLaterMatter();
  await openIssueStep();
  await saveDraft(1);
  expect(prefillReads).toBe(2);
  // The first attempt can still be running when the second one arrives.
  await saveDraft(2);
  await saveDraft(3);
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
  const [first] = requests;
  expect(first).toMatchObject({
    matters: [{ workspaceId: FIRST_MATTER_ID, timeEntryIds: [FIRST_ENTRY_ID] }],
  });
  expect(requests).toHaveLength(3);
  expect(new Set(requests.map((body) => JSON.stringify(body))).size).toBe(1);
  expect(requestKeys.at(0)).toBeTruthy();
  expect(new Set(requestKeys).size).toBe(1);
});

const expectSameRequestAfter = async (reply: "gateway" | "unreadable") => {
  servedAfterSave = allBilledData;
  saveReplies.push(reply);
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  await saveDraft(1);
  await saveDraft(2);
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
  expect(requests).toHaveLength(2);
  expect(new Set(requests.map((body) => JSON.stringify(body))).size).toBe(1);
  expect(requestKeys.at(0)).toBeTruthy();
  expect(new Set(requestKeys).size).toBe(1);
};

test("after a gateway answer the chosen work stays and is sent again as the same request", async () => {
  await expectSameRequestAfter("gateway");
});

test("after an unreadable answer the chosen work stays and is sent again as the same request", async () => {
  await expectSameRequestAfter("unreadable");
});

const copy = messages.billing.invoiceComposer;
const existingInvoice = {
  workspaceId: FIRST_MATTER_ID,
  invoiceId: toSafeId<"invoice">("00000000-0000-4000-8000-000000000010"),
};
const workReply: WorkReply = {
  code: "time_entry_invoiced",
  existingInvoice,
};

const saveWithPickedDate = async () => {
  await click(copy.continueToDetails);
  await pickInvoiceDate();
  await click(copy.continueToIssue);
  await saveDraft(1);
};

test("the date and excluded matter survive a partial conflict", async () => {
  served = withAddedTime(data);
  servedAfterSave = data;
  saveReplies.push(workReply);
  await mount();
  await screen.findByRole("heading", { name: LATER_NAME });
  await toggleLaterMatter();
  await saveWithPickedDate();
  expect(requests.at(0)?.["matters"]).toEqual([
    {
      workspaceId: FIRST_MATTER_ID,
      timeEntryIds: [FIRST_ENTRY_ID, ADDED_ENTRY_ID],
      expenseIds: [],
    },
  ]);

  await screen.findByText(copy.selectionUpdated);
  const reason = screen
    .getByText(copy.timeEntryInvoiced)
    .closest('[role="status"]');
  expect(reason?.textContent).toContain(copy.notCreated);
  const link = screen.getByRole("link", { name: copy.openInvoice });
  expect(link.getAttribute("href")).toBe(
    `/workspaces/${FIRST_MATTER_ID}/invoices/${existingInvoice.invoiceId}`,
  );
  expect(includeBoxes()).toEqual(["true", "false"]);
  await openIssueStep();
  await saveDraft(2);
  expect(requests.at(1)).toMatchObject({
    invoiceDate: "2025-02-12",
    expectedTotalAmount: 12_000,
    matters: [
      {
        workspaceId: FIRST_MATTER_ID,
        timeEntryIds: [FIRST_ENTRY_ID],
        expenseIds: [],
      },
    ],
  });
  await screen.findByRole("heading", { name: copy.draftSavedTitle });
  expect(screen.queryByText(copy.notCreated)).toBeNull();
});

test("new work after an empty refresh starts unchecked", async () => {
  servedAfterSave = allBilledData;
  saveReplies.push({ code: "time_entry_invoiced" });
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await saveWithPickedDate();
  await screen.findByRole("button", { name: messages.common.done });
  expect(screen.queryByText(copy.nothingToBill)).toBeNull();
  expect(screen.getByText(copy.notCreated)).toBeDefined();
  expect(screen.queryByRole("link", { name: copy.openInvoice })).toBeNull();

  servedAfterSave = withAddedTime(allBilledData);
  await saveElsewhere(SAVE_TIME);
  await screen.findByRole("heading", { name: FIRST_NAME });
  expect(includeBoxes()).toEqual(["false"]);
  const next = screen.getByRole("button", { name: copy.continueToDetails });
  expect(isDisabledControl(next)).toBe(true);
  const box = screen.getByRole("checkbox", { name: copy.include });
  await act(async () => {
    fireEvent.click(box);
  });
  await openIssueStep();
  await saveDraft(2);
  expect(requests.at(1)).toMatchObject({
    invoiceDate: "2025-02-12",
    matters: [
      {
        workspaceId: FIRST_MATTER_ID,
        timeEntryIds: [ADDED_ENTRY_ID],
        expenseIds: [],
      },
    ],
  });
});

test("a refusal in euros leaves the koruna work for a choice", async () => {
  served = mixedCurrencyData;
  servedAfterSave = euroBilledData;
  saveReplies.push(workReply);
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  await saveDraft(1);
  await waitFor(() => expect(includeBoxes()).toEqual([]));
  expect(screen.getByText(copy.timeEntryInvoiced)).toBeDefined();
  const currency = screen.getByRole("combobox", {
    name: messages.common.currency,
  });
  expect(currency.textContent).toBe("EUR");
  expect(screen.queryByRole("heading", { name: LATER_NAME })).toBeNull();
  await chooseKoruna();
  expect(screen.queryByText(copy.notCreated)).toBeNull();
  await openIssueStep();
  await saveDraft(2);
  expect(requests.at(1)).toMatchObject({
    currency: "CZK",
    matters: [
      {
        workspaceId: LATER_MATTER_ID,
        timeEntryIds: [LATER_ENTRY_ID],
        expenseIds: [],
      },
    ],
  });
});

test("a delayed client refresh keeps the current period and holds the next draft", async () => {
  servedAfterSave = allBilledData;
  saveReplies.push(workReply);
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  const reply = Promise.withResolvers<null>();
  holdPrefill = reply.promise;
  await click(copy.saveDraft);
  const link = await screen.findByRole("link", { name: copy.openInvoice });
  await waitFor(() => expect(prefillReads).toBe(2));
  expect(includeBoxes()).toEqual(["true", "true"]);
  await act(async () => link.focus());
  const next = screen.queryByRole("button", { name: copy.continueToDetails });
  await act(async () => reply.resolve(null));
  await waitFor(() => expect(includeBoxes()).toEqual([]));
  expect(next).toBeNull();
  expect(document.activeElement).toBe(link);
  expect(requests).toHaveLength(1);
});

test("a refused selection keeps its period and currency until a successful read", async () => {
  served = mixedCurrencyData;
  servedAfterSave = euroBilledData;
  saveReplies.push(workReply);
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  const reply = Promise.withResolvers<null>();
  holdPrefill = reply.promise;
  prefillFails = true;
  await click(copy.saveDraft);
  await screen.findByText(copy.timeEntryInvoiced);
  const scope = () => {
    const name = messages.billing.clientComposer.periodStart;
    return [
      screen.getByRole("combobox", { name: messages.common.currency }),
      screen.getByRole("button", { name }),
      screen.getByRole("textbox", { name }),
    ].map((control) => isDisabledControl(control));
  };
  const whileReading = scope();
  await act(async () => reply.resolve(null));
  await screen.findByRole("button", { name: messages.common.retry });
  expect(whileReading).toEqual([true, true, true]);
  expect(scope()).toEqual([true, true, true]);
  prefillFails = false;
  await click(messages.common.retry);
  await waitFor(() => expect(includeBoxes()).toEqual([]));
  expect(scope()).toEqual([false, false, false]);
  await chooseKoruna();
  expect(screen.queryByText(copy.notCreated)).toBeNull();
  expect(requests).toHaveLength(1);
});

test("retry refreshes the work without saving another draft", async () => {
  servedAfterSave = allBilledData;
  saveReplies.push(workReply);
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  prefillFails = true;
  await saveDraft(1);
  await screen.findByRole("button", { name: messages.common.retry });
  expect(screen.getByText(copy.timeEntryInvoiced)).toBeDefined();
  expect(screen.queryByText(copy.selectionUpdated)).toBeNull();
  expect(includeBoxes()).toEqual(["true", "true"]);
  expect(
    screen.queryByRole("button", { name: copy.continueToDetails }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: copy.saveDraft })).toBeNull();

  prefillFails = false;
  await click(messages.common.retry);
  await waitFor(() => expect(includeBoxes()).toEqual([]));
  expect(screen.queryByText(copy.selectionUpdated)).toBeNull();
  expect(screen.getByText(copy.notCreated)).toBeDefined();
  expect(
    screen.queryByRole("button", { name: messages.common.retry }),
  ).toBeNull();
  expect(requests).toHaveLength(1);
});

test("a refused invoice shows the work that is left", async () => {
  servedAfterSave = allBilledData;
  saveReplies.push("refused");
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  await saveDraft(1);
  await screen.findByText(messages.billing.invoiceComposer.nothingToBill);
});

test("another selection after a lost reply is a new request, and its refusal shows the work that is left", async () => {
  servedAfterSave = allBilledData;
  saveReplies.push("lost", "refused");
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  await saveDraft(1);
  await click(messages.billing.invoiceComposer.steps.items);
  await toggleLaterMatter();
  await openIssueStep();
  await saveDraft(2);
  expect(new Set(requestKeys).size).toBe(2);
  await screen.findByText(messages.billing.invoiceComposer.nothingToBill);
});

test("another currency after a lost reply shows the client's current work", async () => {
  served = mixedCurrencyData;
  servedAfterSave = euroBilledData;
  saveReplies.push("lost");
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  await saveDraft(1);
  await chooseKoruna();
  // Euros are billed, so no currency is left to choose.
  expect(
    screen.queryByRole("combobox", { name: messages.common.currency }),
  ).toBeNull();
});

test("the same day chosen again after a lost reply keeps the chosen work", async () => {
  servedAfterSave = allBilledData;
  saveReplies.push("lost");
  await mount();
  await screen.findByRole("heading", { name: FIRST_NAME });
  const pickPeriodStart = async () => {
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: messages.billing.clientComposer.periodStart,
        }),
      );
    });
    // By its full date: the calendar can also show the 12th of the next month. It opens on today in the organization's time zone.
    const date = Temporal.Now.plainDateISO("UTC").with({ day: 12 }).toString();
    const cells = await screen.findAllByRole("gridcell");
    const day =
      cells.find((cell) => cell.dataset["date"] === date) ??
      panic(`The calendar shows no ${date}`);
    await act(async () => {
      fireEvent.click(day);
    });
  };
  await pickPeriodStart();
  await screen.findByRole("heading", { name: FIRST_NAME });
  await openIssueStep();
  await saveDraft(1);
  await pickPeriodStart();
  await saveDraft(2);
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
  expect(new Set(requestKeys).size).toBe(1);
});
