import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import { createTranslator } from "use-intl/core";

import { INVOICE_ISSUE_BLOCKERS } from "@stll/api-contract/billing";
import type {
  InvoiceIssueBlocker,
  InvoicePaymentInstruction,
} from "@stll/api-contract/billing";
import { cents } from "@stll/money";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { PAYMENT_XML_RESTRICTIONS } from "@/features/billing/invoice-export-formats";
import messages from "@/i18n/langs/en.json";
import type {
  InvoiceActivity,
  InvoicePrefill,
} from "@/lib/workspaces/queries/invoices";

GlobalRegistrator.register({ url: "http://localhost:3000/invoices/new" });

const { act, useSyncExternalStore } = await import("react");
const {
  act: notifyWithinAct,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} = await import("@testing-library/react");
const { notifyManager, onlineManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createRootRoute, createRouter, createMemoryHistory, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const { formatCurrencyAmount } =
  await import("@/components/billing/format-currency");
const { toSafeId } = await import("@/lib/safe-id");
const { INVOICE_PREFILL_PERMISSION } =
  await import("@/lib/organization/permissions/permission-grant");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { invoiceActivityOptions, invoiceByIdOptions } =
  await import("@/lib/workspaces/queries/invoices");

const GRANT = ownerGrant(BILLING_MATTER_READ_PERMISSION);
const WORKSPACE_ID = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000021",
);
const ENTRY_ID = toSafeId<"timeEntry">("00000000-0000-4000-8000-000000000022");
const INVOICE_ID = toSafeId<"invoice">("00000000-0000-4000-8000-000000000023");
const INVOICE_NUMBER = "2026-0042";
const CLIENT_ID = toSafeId<"contact">("00000000-0000-4000-8000-000000000025");

const SERIES_MISSING = {
  code: "invoice_number_series_missing",
  ...INVOICE_ISSUE_BLOCKERS.invoice_number_series_missing,
} as const satisfies InvoiceIssueBlocker;
const SELLER_MISSING = {
  code: "invoice_seller_profile_missing",
  ...INVOICE_ISSUE_BLOCKERS.invoice_seller_profile_missing,
} as const satisfies InvoiceIssueBlocker;
const SELLER_VAT_ID_MISSING = {
  code: "invoice_seller_vat_id_missing",
  ...INVOICE_ISSUE_BLOCKERS.invoice_seller_vat_id_missing,
  rule: "cz_vat_act_s29",
} as const satisfies InvoiceIssueBlocker;
const BUYER_ADDRESS_MISSING = {
  code: "invoice_buyer_address_missing",
  ...INVOICE_ISSUE_BLOCKERS.invoice_buyer_address_missing,
  rule: "cz_vat_act_s29",
} as const satisfies InvoiceIssueBlocker;

const prefill = (issueBlockers: InvoiceIssueBlocker[]) =>
  ({
    currency: "EUR",
    language: "en",
    invoiceDate: "2026-10-30",
    taxableSupplyDate: "2026-10-28",
    dueDays: 14,
    dueDaysSource: "default",
    seller: {
      id: toSafeId<"sellerProfile">("00000000-0000-4000-8000-000000000024"),
      legalName: "Harbour Legal",
      vatId: null,
      vatPayer: false,
      defaultCurrency: "EUR",
    },
    sellerSource: "default",
    issueBlockers,
    clientId: CLIENT_ID,
    buyer: {
      buyerName: "Northwind Shipping",
      buyerRegistrationId: null,
      buyerTaxId: null,
      buyerVatId: null,
      buyerAddressLine1: null,
      buyerAddressLine2: null,
      buyerCity: null,
      buyerPostalCode: null,
      buyerCountry: "DE",
    },
    buyerSource: "client",
    vat: {
      vatTreatment: "not_vat_payer",
      vatRateBps: 0,
      reason: "seller_not_vat_payer",
    },
    vatRatePeriods: [],
    billingMode: "hourly",
    flatFeeAmount: null,
    timeEntries: [
      {
        id: ENTRY_ID,
        userId: null,
        dateWorked: "2026-10-28",
        durationMinutes: 60,
        billedMinutes: 60,
        rateAtEntry: cents(20_000),
        currency: "EUR",
        narrative: "Review of the charter party",
        invoiceNarrative: null,
        noCharge: false,
        taskCode: null,
        activityCode: null,
        timekeeperName: null,
      },
    ],
    expenses: [],
  }) satisfies InvoicePrefill;

/** A fixed answer to the issue request; without one the server issues it. */
let transitionAnswer: Response | null = null;
/** What the stored invoice is worth when it is read. */
let storedAmount = 20_000;
/** Holds back every read of the invoice after the first. */
let holdFirstRead: Promise<undefined> | undefined;
let holdLaterReads: Promise<undefined> | undefined;
let invoiceReads = 0;
/** When the issue request loses its reply. */
let lostReply: "before_commit" | "after_commit" | null = null;
/** What the person gets in place of the lost reply. */
let lostAs: "connection" | "crash" = "connection";
/** Someone else voids the invoice as soon as it is issued. */
let voidedOnceIssued = false;
let invoiceStatus: "draft" | "finalized" | "void" = "draft";
let invoiceReadable = true;
let storedInstruction: InvoicePaymentInstruction | undefined;
let holdDraft: Promise<void> | undefined;
const requests: string[] = [];
/** What each draft was created from. */
const drafts: unknown[] = [];

/** The API answers every failure it cannot name this way: see
 *  API_ERROR_CODE.internalServerError in apps/api/src/lib/api-handlers.ts. */
const loseReply = (): Response => {
  if (lostAs === "connection") {
    throw new TypeError("Connection lost while issuing the invoice");
  }
  return Response.json(
    { code: "internal_server_error", message: "Internal server error" },
    { status: 500 },
  );
};

let activity: InvoiceActivity = [];
const activityReplies: Promise<Response>[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith(`/invoices/${WORKSPACE_ID}/ai-activity`)) {
      const body: unknown = await request.json();
      if (
        !body ||
        typeof body !== "object" ||
        !("months" in body) ||
        !Array.isArray(body.months)
      ) {
        return panic("Expected selected invoice months");
      }
      const { months } = body;
      const reply = activityReplies.shift();
      if (reply) {
        return await reply;
      }
      return Response.json(
        activity.filter((row) => months.includes(row.month)),
      );
    }
    requests.push(`${request.method} ${path}`);
    if (
      request.method === "PUT" &&
      (path.endsWith(`/invoices/${WORKSPACE_ID}`) ||
        path.endsWith(`/invoices/${WORKSPACE_ID}/payment-instructions`))
    ) {
      drafts.push(await request.json());
      await holdDraft;
      return Response.json({ id: INVOICE_ID, totalAmount: 20_000 });
    }
    if (
      request.method === "POST" &&
      path.endsWith(`/invoices/${WORKSPACE_ID}/${INVOICE_ID}/transition`)
    ) {
      if (transitionAnswer !== null) {
        return transitionAnswer;
      }
      const lost = lostReply;
      lostReply = null;
      if (lost === "before_commit") {
        return loseReply();
      }
      // The API answers a repeated finalize this way: see "rejects a repeated
      // finalize" in apps/api/src/handlers/invoices/transition.integration.test.ts.
      if (invoiceStatus !== "draft") {
        return Response.json(
          {
            code: "invoice_transition_unavailable",
            message: "Cannot finalize invoice from its current status",
          },
          { status: 409 },
        );
      }
      invoiceStatus = voidedOnceIssued ? "void" : "finalized";
      if (lost === "after_commit") {
        return loseReply();
      }
      return Response.json({ id: INVOICE_ID });
    }
    if (
      request.method === "GET" &&
      path.endsWith(`/invoices/${WORKSPACE_ID}/${INVOICE_ID}`)
    ) {
      invoiceReads += 1;
      await (invoiceReads === 1 ? holdFirstRead : holdLaterReads);
      if (!invoiceReadable) {
        throw new TypeError("Connection lost while reading the invoice");
      }
      return Response.json({
        id: INVOICE_ID,
        status: invoiceStatus,
        invoiceNumber: invoiceStatus === "draft" ? null : INVOICE_NUMBER,
        totalAmount: storedAmount,
        currency: storedInstruction ? "CZK" : "EUR",
        ...(storedInstruction && { paymentInstruction: storedInstruction }),
        dueDate: "2026-11-13",
      });
    }
    return panic("Unexpected invoice composer request", {
      method: request.method,
      path,
    });
  },
  { preconnect: () => undefined },
);

const { InvoiceComposer } = await import("./invoice-composer");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  activity = [];
  activityReplies.length = 0;
  notifyManager.setNotifyFunction((notify) => notify());
  await act(async () => {
    stellaToast.dismiss();
    cleanup();
  });
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  holdDraft = undefined;
  transitionAnswer = null;
  lostReply = null;
  storedAmount = 20_000;
  holdFirstRead = undefined;
  holdLaterReads = undefined;
  invoiceReads = 0;
  lostAs = "connection";
  voidedOnceIssued = false;
  invoiceStatus = "draft";
  invoiceReadable = true;
  storedInstruction = undefined;
  requests.length = 0;
  drafts.length = 0;
  resetUserErrorReportDedupeForTests();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const MEMBER = {
  id: "billing-member",
  activeOrganizationId: "organization-1",
  email: "member@example.test",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const mountAtDetailsStep = async (issueBlockers: InvoiceIssueBlocker[]) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: MEMBER.activeOrganizationId,
      userId: MEMBER.id,
    }),
    { timeZone: "UTC" },
  );
  const root = createRootRoute({
    component: () => (
      <InvoiceComposer
        grant={GRANT}
        pendingApprovalCount={0}
        prefill={prefill(issueBlockers)}
        workspaceId={WORKSPACE_ID}
      />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <PendingTextIntlScope formattingLocale="en">
            <AuthenticatedUserProvider user={MEMBER}>
              <ToastProvider closeLabel="Close notification">
                <RouterProvider router={router} />
              </ToastProvider>
            </AuthenticatedUserProvider>
          </PendingTextIntlScope>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await click(messages.billing.invoiceComposer.continueToDetails);
};

const mountAtIssueStep = async (issueBlockers: InvoiceIssueBlocker[]) => {
  await mountAtDetailsStep(issueBlockers);
  await click(messages.billing.invoiceComposer.continueToIssue);
};

const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name }));
  });
};

const button = (name: string) =>
  screen.getByRole<HTMLButtonElement>("button", { name });

const toastText = (slot: "title" | "description") =>
  [...document.querySelectorAll(`[data-slot="toast-${slot}"]`)].map(
    (node) => node.textContent,
  );

test("without a number series the review step is not ready and names where to set one up", async () => {
  await mountAtIssueStep([SERIES_MISSING]);

  expect(
    screen.getByText(messages.billing.invoiceComposer.notReadyTitle),
  ).toBeDefined();
  expect(
    screen.queryByText(messages.billing.invoiceComposer.readyTitle),
  ).toBeNull();
  expect(
    screen.getByText(messages.errors.apiCodes.invoiceNumberSeriesMissing, {
      selector: "li span",
    }),
  ).toBeDefined();
  expect(
    screen
      .getByRole("link", { name: messages.billing.numberSeries.title })
      .getAttribute("href"),
  ).toBe("/settings/organization/billing");
  expect(
    screen
      .getByRole("button", {
        name: messages.billing.invoiceComposer.issueInvoice,
        description: messages.errors.apiCodes.invoiceNumberSeriesMissing,
      })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  // The work is not lost: a draft still saves.
  expect(
    isDisabledControl(button(messages.billing.invoiceComposer.saveDraft)),
  ).toBe(false);
  expect(requests).toEqual([]);
});

test("without a seller the review step links to the billing profiles", async () => {
  await mountAtIssueStep([SELLER_MISSING]);

  expect(
    screen.getByText(messages.errors.apiCodes.invoiceSellerProfileMissing, {
      selector: "li span",
    }),
  ).toBeDefined();
  expect(
    screen
      .getByRole("link", { name: messages.settings.menu.billing })
      .getAttribute("href"),
  ).toBe("/settings/organization/billing");
  expect(
    screen
      .getByRole("button", {
        name: messages.billing.invoiceComposer.issueInvoice,
        description: messages.errors.apiCodes.invoiceSellerProfileMissing,
      })
      .getAttribute("aria-disabled"),
  ).toBe("true");
});

test("a missing particular shows beside the field that fixes it, with a link to its record", async () => {
  await mountAtDetailsStep([SELLER_VAT_ID_MISSING, BUYER_ADDRESS_MISSING]);

  expect(
    screen.getByText(messages.errors.apiCodes.invoiceSellerVatIdMissing),
  ).toBeDefined();
  expect(
    screen
      .getByRole("link", { name: messages.billing.sellerProfiles.edit })
      .getAttribute("href"),
  ).toBe("/settings/organization/billing");
  expect(
    screen.getByText(messages.errors.apiCodes.invoiceBuyerAddressMissing),
  ).toBeDefined();
  expect(
    screen
      .getByRole("link", { name: messages.contacts.editContact })
      .getAttribute("href"),
  ).toBe(`/contacts/${CLIENT_ID}`);

  await click(messages.billing.invoiceComposer.continueToIssue);
  expect(
    screen.getByText(messages.billing.invoiceComposer.notReadyTitle),
  ).toBeDefined();
  expect(
    screen
      .getByRole("button", {
        name: messages.billing.invoiceComposer.issueInvoice,
        description: messages.errors.apiCodes.invoiceSellerVatIdMissing,
      })
      .getAttribute("aria-disabled"),
  ).toBe("true");
});

test("a refused issue shows the reason its code names, and that the draft was kept", async () => {
  // Ready when reviewed; the series is gone by the time the issue arrives.
  transitionAnswer = Response.json(
    {
      code: SERIES_MISSING.code,
      message: "No default number series configured for this document type",
      hint: "Create a number series (number-series.create) for this documentType and this seller or all sellers, set it as default, then finalize again.",
    },
    { status: 409 },
  );
  await mountAtIssueStep([]);
  expect(
    screen.getByText(messages.billing.invoiceComposer.readyTitle),
  ).toBeDefined();

  await click(messages.billing.invoiceComposer.issueInvoice);

  await waitFor(() =>
    expect(toastText("title")).toEqual([
      messages.errors.apiCodes.invoiceNumberSeriesMissing,
    ]),
  );
  expect(toastText("description")).toEqual([
    messages.billing.invoiceComposer.issueFailed,
  ]);
  expect(requests).toEqual([
    `PUT /v1/invoices/${WORKSPACE_ID}`,
    `POST /v1/invoices/${WORKSPACE_ID}/${INVOICE_ID}/transition`,
  ]);
});

test("a refusal without a code keeps the generic message", async () => {
  transitionAnswer = Response.json(
    { message: "The invoice changed while it was being finalized" },
    { status: 409 },
  );
  await mountAtIssueStep([]);

  await click(messages.billing.invoiceComposer.issueInvoice);

  await waitFor(() =>
    expect(toastText("title")).toEqual([
      messages.billing.invoiceComposer.issueFailed,
    ]),
  );
  expect(toastText("description")).toEqual([]);
  // It changed nothing, so there is nothing to read back.
  expect(requests).toEqual([
    `PUT /v1/invoices/${WORKSPACE_ID}`,
    `POST /v1/invoices/${WORKSPACE_ID}/${INVOICE_ID}/transition`,
  ]);
});

test("saving the draft locks every route back to editable invoice steps", async () => {
  await mountAtIssueStep([]);
  const gate = Promise.withResolvers<undefined>();
  holdDraft = gate.promise;
  try {
    await click(messages.billing.invoiceComposer.saveDraft);
    await waitFor(() =>
      expect(button(messages.common.back).getAttribute("aria-disabled")).toBe(
        "true",
      ),
    );
    for (const name of [
      messages.billing.invoiceComposer.steps.items,
      messages.common.details,
    ]) {
      const step = button(name);
      fireEvent.click(step);
      expect(
        screen.queryByRole("button", {
          name: messages.billing.invoiceComposer.saveDraft,
        }),
      ).not.toBeNull();
      expect(step.getAttribute("aria-disabled")).toBe("true");
    }
  } finally {
    gate.resolve(undefined);
    await waitFor(() => expect(clients.at(0)?.isMutating()).toBe(0));
  }
});

const TRANSITION_REQUEST = `POST /v1/invoices/${WORKSPACE_ID}/${INVOICE_ID}/transition`;
const issueRequests = () =>
  requests.filter((request) => request === TRANSITION_REQUEST);
const ISSUED_TITLE = messages.billing.invoiceComposer.issuedTitle.replace(
  "{number}",
  () => INVOICE_NUMBER,
);

test.each([{ kind: "connection" }, { kind: "crash" }] as const)(
  "an issue whose reply was lost ($kind) after the server issued it ends as issued",
  async ({ kind }) => {
    lostReply = "after_commit";
    lostAs = kind;
    await mountAtIssueStep([]);

    await click(messages.billing.invoiceComposer.issueInvoice);

    expect(
      await screen.findByRole("heading", { name: ISSUED_TITLE }),
    ).toBeDefined();
    expect(toastText("title")).toEqual([]);
    expect(issueRequests()).toHaveLength(1);
  },
);

test.each([{ kind: "connection" }, { kind: "crash" }] as const)(
  "an issue lost ($kind) before the server issued it stays a draft that can be issued again",
  async ({ kind }) => {
    lostReply = "before_commit";
    lostAs = kind;
    await mountAtIssueStep([]);

    await click(messages.billing.invoiceComposer.issueInvoice);

    expect(
      await screen.findByRole("heading", {
        name: messages.billing.invoiceComposer.draftSavedTitle,
      }),
    ).toBeDefined();
    await waitFor(() => expect(toastText("title")).toHaveLength(1));
    // Beside the reason when there is one to show, in its place otherwise.
    expect([...toastText("title"), ...toastText("description")]).toContain(
      messages.billing.invoiceComposer.issueFailed,
    );

    await click(messages.billing.invoiceComposer.issueInvoice);

    expect(
      await screen.findByRole("heading", { name: ISSUED_TITLE }),
    ).toBeDefined();
    expect(issueRequests()).toHaveLength(2);
    expect(
      requests.filter((request) => request.startsWith("PUT ")),
    ).toHaveLength(1);
  },
);

test("a draft read back after a lost issue shows what it is worth now", async () => {
  lostReply = "before_commit";
  storedAmount = 45_600;
  const laterReads = Promise.withResolvers<undefined>();
  holdLaterReads = laterReads.promise;
  await mountAtIssueStep([]);

  await click(messages.billing.invoiceComposer.issueInvoice);

  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
  expect(document.body.textContent).toContain("456.00");
  expect(document.body.textContent).not.toContain("200.00");
  await act(async () => {
    laterReads.resolve(undefined);
    await laterReads.promise;
  });
});

test("an issue nobody can confirm says so until the invoice can be read", async () => {
  lostReply = "after_commit";
  invoiceReadable = false;
  await mountAtIssueStep([]);

  await click(messages.billing.invoiceComposer.issueInvoice);

  expect(
    await screen.findByRole("heading", {
      name: messages.billing.invoices.statusUnconfirmed,
    }),
  ).toBeDefined();
  expect(toastText("title")).toEqual([]);
  // Issuing again is not offered while the first attempt is unknown.
  expect(
    screen.queryByRole("button", {
      name: messages.billing.invoiceComposer.issueInvoice,
    }),
  ).toBeNull();

  invoiceReadable = true;
  await waitFor(() =>
    expect(
      button(messages.common.refresh).getAttribute("aria-busy"),
    ).toBeNull(),
  );
  await click(messages.common.refresh);

  expect(
    await screen.findByRole("heading", { name: ISSUED_TITLE }),
  ).toBeDefined();
  expect(issueRequests()).toHaveLength(1);
});

test("an issued invoice that cannot be read is never called a draft", async () => {
  invoiceReadable = false;
  await mountAtIssueStep([]);

  await click(messages.billing.invoiceComposer.issueInvoice);

  expect(
    await screen.findByRole("heading", {
      name: messages.billing.invoiceComposer.issuedWithoutNumberTitle,
    }),
  ).toBeDefined();
  expect(toastText("title")).toEqual([]);

  invoiceReadable = true;
  await click(messages.common.refresh);

  expect(
    await screen.findByRole("heading", { name: ISSUED_TITLE }),
  ).toBeDefined();
  expect(issueRequests()).toHaveLength(1);
});

test("an issue found not to have happened after all says so and can be retried", async () => {
  lostReply = "before_commit";
  invoiceReadable = false;
  await mountAtIssueStep([]);
  await click(messages.billing.invoiceComposer.issueInvoice);
  await screen.findByRole("heading", {
    name: messages.billing.invoices.statusUnconfirmed,
  });
  await waitFor(() =>
    expect(
      button(messages.common.refresh).getAttribute("aria-busy"),
    ).toBeNull(),
  );
  expect(toastText("description")).toEqual([]);

  invoiceReadable = true;
  await click(messages.common.refresh);

  expect(
    await screen.findByRole("heading", {
      name: messages.billing.invoiceComposer.draftSavedTitle,
    }),
  ).toBeDefined();
  await waitFor(() =>
    expect(toastText("description")).toEqual([
      messages.billing.invoiceComposer.issueFailed,
    ]),
  );
  expect(button(messages.billing.invoiceComposer.issueInvoice)).toBeDefined();
  expect(issueRequests()).toHaveLength(1);
});

test.each([null, "after_commit"] as const)(
  "an invoice voided before it is read back is shown as voided (lost reply: %s)",
  async (lost) => {
    lostReply = lost;
    voidedOnceIssued = true;
    await mountAtIssueStep([]);

    await click(messages.billing.invoiceComposer.issueInvoice);

    expect(
      await screen.findByRole("heading", {
        name: `${INVOICE_NUMBER} · ${messages.billing.invoices.statuses.void}`,
      }),
    ).toBeDefined();
    expect(screen.queryByRole("heading", { name: ISSUED_TITLE })).toBeNull();
  },
);

const cacheDraft = async () => {
  const client = clients.at(0) ?? panic("The composer mounts with a client");
  const cached = await client.query(
    invoiceByIdOptions(GRANT, {
      workspaceId: WORKSPACE_ID,
      invoiceId: INVOICE_ID,
    }),
  );
  expect(cached.status).toBe("draft");
};

test("a draft cached before the issue does not hide that it was issued", async () => {
  await mountAtIssueStep([]);
  await cacheDraft();

  await click(messages.billing.invoiceComposer.issueInvoice);

  expect(
    await screen.findByRole("heading", { name: ISSUED_TITLE }),
  ).toBeDefined();
});

test.each([
  {
    lost: null,
    title: messages.billing.invoiceComposer.issuedWithoutNumberTitle,
  },
  {
    lost: "after_commit",
    title: messages.billing.invoices.statusUnconfirmed,
  },
] as const)(
  "a draft cached before the issue is not shown when the invoice cannot be read (lost reply: $lost)",
  async ({ lost, title }) => {
    await mountAtIssueStep([]);
    await cacheDraft();
    lostReply = lost;
    invoiceReadable = false;

    await click(messages.billing.invoiceComposer.issueInvoice);

    expect(await screen.findByRole("heading", { name: title })).toBeDefined();
    expect(
      screen.queryByRole("button", {
        name: messages.billing.invoiceComposer.issueInvoice,
      }),
    ).toBeNull();
  },
);

test("a retried issue stays issued when the invoice cannot be read afterwards", async () => {
  lostReply = "before_commit";
  await mountAtIssueStep([]);
  await click(messages.billing.invoiceComposer.issueInvoice);
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });

  invoiceReadable = false;
  await click(messages.billing.invoiceComposer.issueInvoice);

  expect(
    await screen.findByRole("heading", {
      name: messages.billing.invoiceComposer.issuedWithoutNumberTitle,
    }),
  ).toBeDefined();
  expect(
    screen.queryByRole("button", {
      name: messages.billing.invoiceComposer.issueInvoice,
    }),
  ).toBeNull();

  invoiceReadable = true;
  await click(messages.common.refresh);

  expect(
    await screen.findByRole("heading", { name: ISSUED_TITLE }),
  ).toBeDefined();
  expect(
    screen.queryByRole("button", { name: messages.common.refresh }),
  ).toBeNull();
  expect(issueRequests()).toHaveLength(2);
});

const ADDED_ENTRY_ID = toSafeId<"timeEntry">(
  "00000000-0000-4000-8000-000000000031",
);
const ADDED_EXPENSE_ID = toSafeId<"expense">(
  "00000000-0000-4000-8000-000000000032",
);

/** Mounts the composer on a prefill a later refresh can replace. */
const mountRefreshable = async (initial: InvoicePrefill) => {
  // The activity query mounts the note switch after the form has rendered.
  if (activity.length > 0) {
    notifyManager.setNotifyFunction((notify) => {
      notifyWithinAct(() => notify());
    });
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: MEMBER.activeOrganizationId,
      userId: MEMBER.id,
    }),
    { timeZone: "UTC" },
  );
  let served = initial;
  const readers = new Set<() => void>();
  const subscribe = (reader: () => void) => {
    readers.add(reader);
    return () => readers.delete(reader);
  };
  const Refreshable = () => {
    const current = useSyncExternalStore(subscribe, () => served);
    return (
      <InvoiceComposer
        grant={GRANT}
        pendingApprovalCount={0}
        activityGrant={ownerGrant(INVOICE_PREFILL_PERMISSION)}
        prefill={current}
        workspaceId={WORKSPACE_ID}
      />
    );
  };
  const router = createRouter({
    routeTree: createRootRoute({ component: Refreshable }),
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
              </AuthenticatedUserProvider>
            </PendingTextIntlScope>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  await screen.findAllByRole("checkbox", {
    name: messages.billing.invoiceComposer.include,
  });
  return async (next: InvoicePrefill) => {
    await act(async () => {
      served = next;
      for (const read of readers) {
        read();
      }
    });
  };
};

const includeBoxes = () =>
  screen
    .getAllByRole("checkbox", {
      name: messages.billing.invoiceComposer.include,
    })
    .map((box) => box.getAttribute("aria-checked"));

/** The amount the composer leads with: what the invoice comes to. */
const expectTotal = (amount: number) =>
  expect(
    screen.getByRole("heading", {
      name: formatCurrencyAmount(amount, "EUR"),
    }),
  ).toBeDefined();

/** Saves the draft from the items step and returns what was sent. */
const savedDraft = async () => {
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.billing.invoiceComposer.saveDraft);
  await waitFor(() => expect(drafts).toHaveLength(1));
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
  return drafts.at(0);
};

const opened = (): InvoicePrefill => prefill([]);
const openedEntry = () =>
  opened().timeEntries.at(0) ?? panic("Missing opened entry");
const addedExpense = (currency: string) => ({
  id: ADDED_EXPENSE_ID,
  dateIncurred: "2026-10-29",
  amount: cents(5000),
  markup: 0,
  currency,
  category: "other" as const,
  description: "Court fee",
  invoiceDescription: null,
});

const openPaymentReview = async () => {
  const base = opened();
  await mountRefreshable({
    ...base,
    currency: "CZK",
    paymentInstructionCurrency: "CZK",
    buyer: { ...base.buyer, buyerCountry: "CZ" },
    timeEntries: [{ ...openedEntry(), currency: "CZK" }],
  });
  const copy = messages.billing.invoiceComposer;
  await click(copy.continueToDetails);
  await click(copy.continueToIssue);
};

test("a cash request is saved for review without issuing or recording a payment", async () => {
  await openPaymentReview();
  const copy = messages.billing.invoiceComposer;
  const method = messages.billing.invoices.payments;
  const choices = await screen.findByRole("group", { name: method.method });
  const warningId =
    choices.getAttribute("aria-describedby") ?? panic("Missing XML warning ID");
  const warning =
    document.querySelector(`[id="${warningId}"]`) ??
    panic("Missing XML warning");
  expect(warning.textContent).toBe(
    `${copy.instructionDefault} ${copy.instructionLock} ${copy.xmlFormats}`,
  );
  expect(screen.queryByText("POHODA (XML)")).toBeNull();
  expect(button(copy.defaultInstruction).getAttribute("aria-pressed")).toBe(
    "true",
  );
  await click(copy.xmlFormats);
  const formatsDialog = await screen.findByRole("dialog", {
    name: copy.xmlFormats,
  });
  const translate = createTranslator({ locale: "en", messages });
  expect(
    Array.from(
      formatsDialog.querySelectorAll("li"),
      (item) => item.textContent,
    ),
  ).toEqual(PAYMENT_XML_RESTRICTIONS.map(({ message }) => translate(message)));
  expect(formatsDialog.textContent).toContain(copy.xmlChoices);
  expect(formatsDialog.textContent).toContain(copy.xmlAlternatives);
  await click(copy.xmlFormats);
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: copy.xmlFormats }) === null,
    ).toBe(true),
  );
  await click(method.methods.card);
  expect(button(method.methods.card).getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByText(copy.readyTitle)).toBeNull();
  expect(screen.queryByRole("button", { name: copy.issueInvoice })).toBeNull();
  await click(method.methods.card);
  expect(button(method.methods.card).getAttribute("aria-pressed")).toBe("true");
  await click(copy.defaultInstruction);
  expect(button(copy.defaultInstruction).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(button(copy.issueInvoice)).toBeDefined();
  expect(screen.getByText(copy.readyTitle)).toBeDefined();
  expect(screen.queryByText(copy.instructionNotice)).toBeNull();
  await click(method.methods.cash);
  expect(button(method.methods.cash).getAttribute("aria-pressed")).toBe("true");
  expect(button(method.methods.card).getAttribute("aria-pressed")).toBe(
    "false",
  );
  expect(warning.textContent).toBe(
    `${copy.instructionPrint} ${copy.instructionLock} ${copy.xmlFormats}`,
  );
  expect(screen.queryByText(copy.readyDescription)).toBeNull();
  expect(await screen.findByText(copy.instructionNotice)).toBeDefined();
  expect(screen.queryByRole("button", { name: copy.issueInvoice })).toBeNull();
  storedInstruction = "cash";
  await click(copy.saveDraft);
  await screen.findByRole("heading", { name: copy.draftSavedTitle });
  expect(screen.getByText(method.methods.cash)).toBeDefined();
  expect(
    requests.some((req) =>
      req.endsWith(`/invoices/${WORKSPACE_ID}/payment-instructions`),
    ),
  ).toBe(true);
  expect(
    requests.some((req) => req.endsWith(`/invoices/${WORKSPACE_ID}`)),
  ).toBe(false);
  expect(drafts).toMatchObject([
    {
      currency: "CZK",
      paymentInstruction: { method: "cash", xml: "unavailable" },
    },
  ]);
  expect(
    requests.some(
      (req) => req.endsWith("/transition") || req.endsWith("/payments"),
    ),
  ).toBe(false);
});

test("refreshing a saved cash draft confirms its method without saving again", async () => {
  await openPaymentReview();
  const copy = messages.billing.invoiceComposer;
  const { cash, card } = messages.billing.invoices.payments.methods;
  await click(cash);
  storedInstruction = "cash";
  invoiceReadable = false;
  const first = Promise.withResolvers<undefined>();
  holdFirstRead = first.promise;
  const create = `PUT /v1/invoices/${WORKSPACE_ID}/payment-instructions`;
  const detail = `GET /v1/invoices/${WORKSPACE_ID}/${INVOICE_ID}`;
  await click(copy.saveDraft);
  try {
    await waitFor(() => expect(requests).toEqual([create, detail]));
    expect(
      screen.queryByRole("button", { name: messages.common.refresh }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { name: copy.draftSavedTitle }),
    ).toBeNull();
  } finally {
    await act(async () => {
      first.resolve(undefined);
      await first.promise;
    });
  }

  await screen.findByRole("heading", { name: copy.draftSavedTitle });
  expect(screen.getByRole("link", { name: copy.openInvoice })).toBeDefined();
  expect(screen.queryByText(cash)).toBeNull();
  expect(screen.queryByText(card)).toBeNull();
  expect(requests).toEqual([create, detail]);
  await waitFor(() =>
    expect(
      button(messages.common.refresh).getAttribute("aria-busy"),
    ).toBeNull(),
  );

  const refresh = button(messages.common.refresh);
  const retry = Promise.withResolvers<undefined>();
  holdLaterReads = retry.promise;
  await act(async () => refresh.focus());
  await click(messages.common.refresh);
  try {
    await waitFor(() => expect(refresh.getAttribute("aria-busy")).toBe("true"));
    expect(isDisabledControl(refresh)).toBe(true);
    expect(
      screen.getByRole("button", {
        name: messages.common.refresh,
        description: messages.common.loading,
      }),
    ).toBe(refresh);
    expect(document.activeElement).toBe(refresh);
    await click(messages.common.refresh);
    expect(requests).toEqual([create, detail, detail]);
  } finally {
    await act(async () => {
      retry.resolve(undefined);
      await retry.promise;
    });
  }
  await waitFor(() => expect(refresh.getAttribute("aria-busy")).toBeNull());
  expect(document.activeElement).toBe(refresh);
  expect(button(messages.common.refresh)).toBe(refresh);
  expect(
    screen.getByRole("heading", { name: copy.draftSavedTitle }),
  ).toBeDefined();
  expect(screen.queryByRole("button", { name: copy.saveDraft })).toBeNull();
  expect(screen.queryByText(cash)).toBeNull();
  expect(requests).toEqual([create, detail, detail]);

  invoiceReadable = true;
  await click(messages.common.refresh);

  expect(await screen.findByText(cash)).toBeDefined();
  expect(
    screen.queryByRole("button", { name: messages.common.refresh }),
  ).toBeNull();
  expect(requests).toEqual([create, detail, detail, detail]);
  expect(drafts).toMatchObject([
    { paymentInstruction: { method: "cash", xml: "unavailable" } },
  ]);
});

test("work a refresh adds is listed and billed only once ticked", async () => {
  const refresh = await mountRefreshable(opened());
  expect(includeBoxes()).toEqual(["true"]);
  await refresh({
    ...opened(),
    timeEntries: [openedEntry(), { ...openedEntry(), id: ADDED_ENTRY_ID }],
    expenses: [addedExpense("EUR")],
  });
  expect(includeBoxes()).toEqual(["true", "false", "false"]);
  expectTotal(20_000);
  const added = screen
    .getAllByRole("checkbox", {
      name: messages.billing.invoiceComposer.include,
    })
    .slice(1);
  for (const box of added) {
    await act(async () => {
      fireEvent.click(box);
    });
  }
  expect(includeBoxes()).toEqual(["true", "true", "true"]);
  expectTotal(45_000);
  expect(await savedDraft()).toMatchObject({
    currency: "EUR",
    expectedTotalAmount: 45_000,
    timeEntryIds: [ENTRY_ID, ADDED_ENTRY_ID],
    expenseIds: [ADDED_EXPENSE_ID],
    entryAdjustments: [],
  });
});

test("an entry nobody changed follows its time changed elsewhere", async () => {
  const refresh = await mountRefreshable(opened());
  // Passing through the hours without a change decides nothing.
  const hours = screen.getByRole("textbox", {
    name: messages.billing.invoiceComposer.billedHours,
  });
  await act(async () => {
    fireEvent.focus(hours);
    fireEvent.blur(hours);
  });
  const toggle = async () => {
    await act(async () => {
      fireEvent.click(
        screen.getByRole("checkbox", {
          name: messages.billing.invoiceComposer.include,
        }),
      );
    });
  };
  await toggle();
  await toggle();
  await refresh({
    ...opened(),
    timeEntries: [{ ...openedEntry(), billedMinutes: 120 }],
  });
  // Two hours at the entry's rate, not the hour it had before.
  expectTotal(40_000);
  expect(await savedDraft()).toMatchObject({
    expectedTotalAmount: 40_000,
    timeEntryIds: [ENTRY_ID],
    entryAdjustments: [],
  });
});

test("hours the person changed stay when the entry changes elsewhere", async () => {
  const refresh = await mountRefreshable(opened());
  const hours = screen.getByRole("textbox", {
    name: messages.billing.invoiceComposer.billedHours,
  });
  await act(async () => {
    fireEvent.change(hours, { target: { value: "0.5" } });
    fireEvent.blur(hours);
  });
  await refresh({
    ...opened(),
    timeEntries: [{ ...openedEntry(), billedMinutes: 120 }],
  });
  expectTotal(10_000);
  expect(await savedDraft()).toMatchObject({
    expectedTotalAmount: 10_000,
    entryAdjustments: [
      { timeEntryId: ENTRY_ID, billedMinutes: 30, noCharge: false },
    ],
  });
});

test("hours being typed outlast a change of the window's width", async () => {
  const matchMedia = window.matchMedia.bind(window);
  let narrow = false;
  const listeners = new Set<() => void>();
  window.matchMedia = (query) => {
    const list = matchMedia(query);
    Object.defineProperty(list, "matches", { get: () => !narrow });
    list.addEventListener = (_type: string, listener: unknown) => {
      if (typeof listener === "function") {
        listeners.add(() => {
          Reflect.apply(listener, list, []);
        });
      }
    };
    return list;
  };
  try {
    await mountRefreshable(opened());
    const billedHours = () =>
      screen.getByRole<HTMLInputElement>("textbox", {
        name: messages.billing.invoiceComposer.billedHours,
      });
    const before = billedHours();
    await act(async () => {
      before.focus();
      fireEvent.change(before, { target: { value: "0.5" } });
    });
    await act(async () => {
      narrow = true;
      for (const listener of listeners) {
        listener();
      }
    });
    const after = billedHours();
    expect(after).not.toBe(before);
    expect(after.value).toBe("0.5");
    expect(document.activeElement).toBe(after);
    await act(async () => after.blur());
    expectTotal(10_000);
  } finally {
    window.matchMedia = matchMedia;
  }
});

test("an entry that leaves the list and returns takes no focus and keeps its billed time", async () => {
  const other = { ...openedEntry(), id: ADDED_ENTRY_ID };
  const both = { ...opened(), timeEntries: [openedEntry(), other] };
  const refresh = await mountRefreshable(both);
  const fields = () =>
    screen.getAllByRole<HTMLInputElement>("textbox", {
      name: messages.billing.invoiceComposer.billedHours,
    });
  await act(async () => {
    fireEvent.change(fields().at(0) ?? panic("Missing hours"), {
      target: { value: "0.5" },
    });
  });
  await refresh({ ...opened(), timeEntries: [other] });
  const elsewhere = screen.getByRole("checkbox", {
    name: messages.billing.invoiceComposer.include,
  });
  await act(async () => elsewhere.focus());
  await refresh(both);

  expect(document.activeElement === elsewhere).toBe(true);
  expect(fields().map(({ value }) => value)).toEqual(["1", "1"]);
});

test("work the opened sheet did not show is never ticked", async () => {
  const czk = { ...openedEntry(), id: ADDED_ENTRY_ID, currency: "CZK" };
  const refresh = await mountRefreshable({
    ...opened(),
    timeEntries: [openedEntry(), czk],
    expenses: [addedExpense("CZK")],
  });
  expect(includeBoxes()).toEqual(["true"]);
  await refresh({
    ...opened(),
    currency: "CZK",
    timeEntries: [czk],
    expenses: [addedExpense("CZK")],
  });
  expect(includeBoxes()).toEqual(["false", "false"]);
});

test("the composer keeps its currency while work in it is offered", async () => {
  const refresh = await mountRefreshable(opened());
  await refresh({
    ...opened(),
    currency: "CZK",
    expenses: [addedExpense("CZK")],
  });
  expect(includeBoxes()).toEqual(["true"]);
  expect(screen.getByText(/another currency than EUR/u)).toBeDefined();
  expectTotal(20_000);
  expect(await savedDraft()).toMatchObject({
    currency: "EUR",
    expectedTotalAmount: 20_000,
    timeEntryIds: [ENTRY_ID],
    expenseIds: [],
  });
});

const withActivity = async () => {
  activity = [
    { month: "2026-10", purpose: "doc_review", uses: 20 },
    { month: "2026-10", purpose: "chat", uses: 12 },
  ];
  await mountRefreshable(opened());
  await screen.findByRole("switch", { name: "Note about AI" });
};
const aiSwitch = () => screen.getByRole("switch", { name: "Note about AI" });
const toggleAi = async () => {
  await act(async () => {
    fireEvent.click(aiSwitch());
  });
};

test("the private line is limited to selected months and the draft starts without a note", async () => {
  await withActivity();
  expect(aiSwitch().getAttribute("aria-checked")).toBe("false");
  expect(
    screen.getByText(
      "Only you see this: document review 20 times, chat 12 times in October",
    ),
  ).toBeDefined();
  expect(await savedDraft()).not.toHaveProperty("notes");
});

test("only the edited sentence goes on the draft and the amount stays the same", async () => {
  await withActivity();
  await toggleAi();
  expect(
    screen.getByText("We used AI to help with document review on this matter."),
  ).toBeDefined();
  await click(messages.common.edit);
  const text = "We used AI to review the documents.";
  await act(async () => {
    fireEvent.change(screen.getByRole("textbox", { name: "Note about AI" }), {
      target: { value: text },
    });
  });
  await click(messages.common.save);
  expectTotal(20_000);
  const draft = await savedDraft();
  expect(draft).toMatchObject({ notes: text, expectedTotalAmount: 20_000 });
  expect(JSON.stringify(draft)).not.toMatch(
    /chat|aiActivity|Only you see this/u,
  );
});

test("chat gives a general sentence which can be removed before saving", async () => {
  activity = [{ month: "2026-10", purpose: "chat", uses: 1 }];
  await mountRefreshable(opened());
  await screen.findByRole("switch", { name: "Note about AI" });
  await toggleAi();
  expect(
    screen.getByText("We used AI to help with work on this matter."),
  ).toBeDefined();
  await toggleAi();
  expect(await savedDraft()).not.toHaveProperty("notes");
});

const noteCopy = messages.billing.invoiceComposer;
const noteLabel = { name: noteCopy.aiNote.title };
const savedNote = "We used AI to review the documents.";
const openEdit = "We used AI to check the charter party.";
const twoMonths = [
  { month: "2026-09", purpose: "doc_review", uses: 2 },
  { month: "2026-10", purpose: "chat", uses: 1 },
] satisfies InvoiceActivity;

const editNote = async (value: string) => {
  await click(messages.common.edit);
  await act(async () => {
    fireEvent.change(screen.getByRole("textbox", noteLabel), {
      target: { value },
    });
  });
};

const openMonthlyNote = async (
  state: "saved" | "editing" | "suggested",
  expenseDate?: string,
) => {
  await mountRefreshable({
    ...opened(),
    timeEntries: [
      openedEntry(),
      { ...openedEntry(), id: ADDED_ENTRY_ID, dateWorked: "2026-09-28" },
    ],
    expenses: expenseDate
      ? [{ ...addedExpense("EUR"), dateIncurred: expenseDate }]
      : [],
  });
  await screen.findByRole("switch", noteLabel);
  await toggleAi();
  if (state !== "suggested") {
    await editNote(savedNote);
    await click(messages.common.save);
  }
  if (state === "editing") {
    await editNote(openEdit);
  }
};

const toggleItem = async (index: number) => {
  const item =
    screen.getAllByRole("checkbox", { name: noteCopy.include }).at(index) ??
    panic("Missing invoice item");
  await act(async () => {
    fireEvent.click(item);
  });
};

const expectNoteHeld = () => {
  for (const name of [noteCopy.continueToDetails, noteCopy.saveDraft]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  expect(drafts).toHaveLength(0);
};

const expectNoteReview = async (text: string, months = ["October 2026"]) => {
  const editor = await screen.findByRole("textbox", noteLabel);
  expect(editor).toHaveProperty("value", text);
  expect(screen.getByText(noteCopy.aiNote.reviewAgain)).toBeDefined();
  const period = screen.getByText(messages.billing.timeReport.period);
  const dates = period.closest("dl")?.querySelector("dd")?.textContent;
  expect(period.tagName).toBe("DT");
  for (const month of months) {
    expect(dates).toContain(month);
  }
  expect(dates).not.toContain("August 2026");
  if (months.length === 1) {
    expect(dates).not.toContain("September 2026");
  }
  expectNoteHeld();
};

const typedNotes = [
  { state: "saved", expected: savedNote, decision: messages.common.save },
  { state: "editing", expected: openEdit, decision: messages.common.cancel },
] as const;

test.each(typedNotes)(
  "a manually removed month keeps the $state note for an explicit decision",
  async ({ state, expected, decision }) => {
    activity = twoMonths;
    await openMonthlyNote(state, "2026-09-29");
    await toggleItem(state === "saved" ? 1 : 2);
    expect(screen.queryByText(noteCopy.aiNote.reviewAgain)).toBeNull();
    await toggleItem(state === "saved" ? 2 : 1);
    await screen.findByText("Only you see this: chat 1 time in October");
    await expectNoteReview(expected);
    await click(decision);
    const draft = await savedDraft();
    expect(draft).toMatchObject({
      timeEntryIds: [ENTRY_ID],
      expenseIds: [],
      expectedTotalAmount: 20_000,
    });
    if (state === "saved") {
      expect(draft).toHaveProperty("notes", savedNote);
    } else {
      expect(draft).not.toHaveProperty("notes");
    }
  },
);

test("a manual selection shows every remaining month beside the new suggestion", async () => {
  activity = [
    { month: "2026-08", purpose: "doc_review", uses: 2 },
    { month: "2026-10", purpose: "chat", uses: 1 },
  ];
  await openMonthlyNote("suggested", "2026-08-29");
  await toggleItem(2);
  const updated = "We used AI to help with work on this matter.";
  await expectNoteReview(updated, ["September 2026", "October 2026"]);
  await click(messages.common.save);
  expect(await savedDraft()).toMatchObject({
    notes: updated,
    timeEntryIds: [ENTRY_ID, ADDED_ENTRY_ID],
    expenseIds: [],
    expectedTotalAmount: 40_000,
  });
});

test("a manual selection without activity can be saved without a hidden note", async () => {
  activity = [{ month: "2026-09", purpose: "doc_review", uses: 2 }];
  await openMonthlyNote("saved");
  await toggleItem(1);
  await screen.findByRole("button", { name: noteCopy.continueToDetails });
  expect(screen.queryByRole("switch", noteLabel)).toBeNull();
  expect(await savedDraft()).not.toHaveProperty("notes");
});

test("a failed activity read after a manual selection retains the edit through retry", async () => {
  activity = twoMonths;
  await openMonthlyNote("editing");
  activityReplies.push(
    Promise.resolve(Response.json({ message: "Unavailable" }, { status: 500 })),
  );
  await toggleItem(1);
  await screen.findByRole("button", { name: messages.common.retry });
  expectNoteHeld();
  expect(screen.queryByRole("textbox", noteLabel)).toBeNull();
  await click(messages.common.retry);
  await expectNoteReview(openEdit);
  await click(messages.common.save);
  expect(await savedDraft()).toHaveProperty("notes", openEdit);
});

test.each(typedNotes)(
  "reselecting the same item restores the $state state without another question",
  async ({ state }) => {
    activity = twoMonths;
    await openMonthlyNote(state);
    await toggleItem(1);
    await screen.findByText("Only you see this: chat 1 time in October");
    await toggleItem(1);
    await screen.findByRole("switch", noteLabel);
    expect(screen.queryByText(noteCopy.aiNote.reviewAgain)).toBeNull();
    if (state === "editing") {
      expect(screen.getByRole("textbox", noteLabel)).toHaveProperty(
        "value",
        openEdit,
      );
      await click(messages.common.cancel);
    }
    expect(screen.getByText(savedNote)).toBeDefined();
    expect(await savedDraft()).toHaveProperty("notes", savedNote);
  },
);

test("a double click keeps the typed note despite a late reply for the other month", async () => {
  activity = twoMonths;
  await openMonthlyNote("editing");
  const reply = Promise.withResolvers<Response>();
  activityReplies.push(reply.promise);
  try {
    await toggleItem(1);
    await waitFor(() => expect(activityReplies).toHaveLength(0));
    expectNoteHeld();
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
    await toggleItem(1);
    expect(await screen.findByRole("textbox", noteLabel)).toHaveProperty(
      "value",
      openEdit,
    );
  } finally {
    await act(async () => {
      reply.resolve(Response.json([]));
      await reply.promise;
    });
  }
  expect(screen.queryByText(noteCopy.aiNote.reviewAgain)).toBeNull();
  expect(screen.getByRole("textbox", noteLabel)).toHaveProperty(
    "value",
    openEdit,
  );
  await click(messages.common.save);
  expect(await savedDraft()).toMatchObject({
    notes: openEdit,
    timeEntryIds: [ENTRY_ID, ADDED_ENTRY_ID],
    expectedTotalAmount: 40_000,
  });
});

test("undoing a selection with no activity restores the saved note for its own months", async () => {
  activity = [{ month: "2026-09", purpose: "doc_review", uses: 2 }];
  await openMonthlyNote("saved");
  await toggleItem(1);
  await screen.findByRole("button", { name: noteCopy.continueToDetails });
  await waitFor(() => expect(clients.at(-1)?.isFetching()).toBe(0));
  expect(screen.queryByRole("switch", noteLabel)).toBeNull();
  await toggleItem(1);
  await screen.findByRole("switch", noteLabel);
  expect(screen.queryByText(noteCopy.aiNote.reviewAgain)).toBeNull();
  expect(screen.getByText(savedNote)).toBeDefined();
  expect(await savedDraft()).toMatchObject({
    notes: savedNote,
    timeEntryIds: [ENTRY_ID, ADDED_ENTRY_ID],
    expectedTotalAmount: 40_000,
  });
});

test("unticking the only item and ticking it again preserves the open edit", async () => {
  await withActivity();
  await toggleAi();
  await editNote(openEdit);
  await toggleItem(0);
  expect(includeBoxes()).toEqual(["false"]);
  expect(screen.queryByRole("textbox", noteLabel)).toBeNull();
  await toggleItem(0);
  await screen.findByRole("switch", noteLabel);
  expect(screen.queryByText(noteCopy.aiNote.reviewAgain)).toBeNull();
  expect(screen.getByRole("textbox", noteLabel)).toHaveProperty(
    "value",
    openEdit,
  );
  await click(messages.common.save);
  expect(await savedDraft()).toHaveProperty("notes", openEdit);
});

test("a pending manual selection holds Save until the current activity arrives", async () => {
  activity = twoMonths;
  await openMonthlyNote("saved");
  const reply = Promise.withResolvers<Response>();
  activityReplies.push(reply.promise);
  try {
    await toggleItem(1);
    await waitFor(() => expect(activityReplies).toHaveLength(0));
    expectNoteHeld();
    expect(screen.queryByRole("textbox", noteLabel)).toBeNull();
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
  } finally {
    await act(async () => {
      reply.resolve(
        Response.json(twoMonths.filter((row) => row.month === "2026-10")),
      );
      await reply.promise;
    });
  }
  await expectNoteReview(savedNote);
  await click(messages.common.save);
  expect(await savedDraft()).toMatchObject({
    notes: savedNote,
    timeEntryIds: [ENTRY_ID],
    expectedTotalAmount: 20_000,
  });
});

test("a late empty activity reply cannot erase a newer edit on a different selection", async () => {
  activity = twoMonths;
  await openMonthlyNote("saved", "2026-08-29");
  const reply = Promise.withResolvers<Response>();
  activityReplies.push(reply.promise);
  try {
    await toggleItem(1);
    await waitFor(() => expect(activityReplies).toHaveLength(0));
    await toggleItem(2);
    await expectNoteReview(savedNote);
    await act(async () => {
      fireEvent.change(screen.getByRole("textbox", noteLabel), {
        target: { value: openEdit },
      });
    });
  } finally {
    await act(async () => {
      reply.resolve(Response.json([]));
      await reply.promise;
    });
  }
  await expectNoteReview(openEdit);
  await click(messages.common.save);
  expect(await savedDraft()).toMatchObject({
    notes: openEdit,
    timeEntryIds: [ENTRY_ID],
    expenseIds: [],
    expectedTotalAmount: 20_000,
  });
});

test.each(typedNotes)(
  "a refresh adding an unchecked expense preserves the $state note for the selected month",
  async ({ state }) => {
    activity = twoMonths;
    const refresh = await mountRefreshable(opened());
    await screen.findByRole("switch", noteLabel);
    await toggleAi();
    await editNote(savedNote);
    await click(messages.common.save);
    if (state === "editing") {
      await editNote(openEdit);
    }
    await refresh({
      ...opened(),
      expenses: [{ ...addedExpense("EUR"), dateIncurred: "2026-09-29" }],
    });
    expect(includeBoxes()).toEqual(["true", "false"]);
    expect(screen.queryByText(noteCopy.aiNote.reviewAgain)).toBeNull();
    if (state === "editing") {
      expect(screen.getByRole("textbox", noteLabel)).toHaveProperty(
        "value",
        openEdit,
      );
      expectNoteHeld();
      await click(messages.common.cancel);
    }
    expect(screen.getByText(savedNote)).toBeDefined();
    expect(await savedDraft()).toMatchObject({
      notes: savedNote,
      timeEntryIds: [ENTRY_ID],
      expenseIds: [],
      expectedTotalAmount: 20_000,
    });
  },
);

test.each(["omit", "recover"])(
  "an offline activity read lets the person %s the note on reconnect",
  async (action) => {
    activity = twoMonths;
    await openMonthlyNote("editing");
    onlineManager.setOnline(false);
    try {
      await toggleItem(1);
      expect(screen.getByText(messages.common.networkError)).toBeDefined();
      expectNoteHeld();
      expect(screen.queryByRole("textbox", noteLabel)).toBeNull();
      expect(aiSwitch().getAttribute("aria-checked")).toBe("true");
      if (action === "omit") {
        await toggleAi();
      }
    } finally {
      await act(async () => onlineManager.setOnline(true));
    }
    await screen.findByText("Only you see this: chat 1 time in October");
    if (action === "recover") {
      await expectNoteReview(openEdit);
      await click(messages.common.save);
    } else {
      expect(aiSwitch().getAttribute("aria-checked")).toBe("false");
    }
    const draft = await savedDraft();
    expect(draft).toMatchObject({
      timeEntryIds: [ENTRY_ID],
      expenseIds: [],
      expectedTotalAmount: 20_000,
    });
    if (action === "recover") {
      expect(draft).toHaveProperty("notes", openEdit);
    } else {
      expect(draft).not.toHaveProperty("notes");
    }
  },
);

test("returning to an earlier month does not restore an opted-in note", async () => {
  activity = [{ month: "2026-10", purpose: "chat", uses: 1 }];
  const refresh = await mountRefreshable(opened());
  await screen.findByRole("switch", { name: "Note about AI" });
  await toggleAi();
  await refresh({
    ...opened(),
    timeEntries: [{ ...openedEntry(), dateWorked: "2026-09-10" }],
  });
  expect(screen.queryByRole("switch", { name: "Note about AI" })).toBeNull();
  await refresh(opened());
  await screen.findByRole("switch", { name: "Note about AI" });
  expect(aiSwitch().getAttribute("aria-checked")).toBe("false");
});

test("the selected note cannot change while the draft is being saved", async () => {
  await withActivity();
  await toggleAi();
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  expect(aiSwitch().getAttribute("aria-checked")).toBe("true");
  const gate = Promise.withResolvers<undefined>();
  holdDraft = gate.promise;
  try {
    await click(messages.billing.invoiceComposer.saveDraft);
    await waitFor(() => expect(drafts).toHaveLength(1));
    expect(screen.queryByRole("switch", { name: "Note about AI" })).toBeNull();
    expect(drafts.at(0)).toMatchObject({
      notes: "We used AI to help with document review on this matter.",
    });
    const pendingSave = screen.getByRole("button", {
      name: messages.billing.invoiceComposer.saveDraft,
    });
    const client = clients.at(0) ?? panic("The composer mounts with a client");
    const options = invoiceActivityOptions(
      ownerGrant(INVOICE_PREFILL_PERMISSION),
      { workspaceId: WORKSPACE_ID, userId: MEMBER.id, months: "2026-10" },
    );
    activityReplies.push(
      Promise.resolve(
        Response.json({ message: "Unavailable" }, { status: 500 }),
      ),
    );
    await act(async () => {
      await client.refetchQueries({ queryKey: options.queryKey, exact: true });
      await new Promise<void>((resolve) => {
        notifyManager.schedule(resolve);
      });
    });
    expect(client.getQueryState(options.queryKey)?.status).toBe("error");
    expect(screen.queryByRole("switch", { name: "Note about AI" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: messages.common.retry }),
    ).toBeNull();
    expect(
      screen.getByRole("button", {
        name: messages.billing.invoiceComposer.saveDraft,
      }),
    ).toBe(pendingSave);
    expect(drafts).toHaveLength(1);
  } finally {
    gate.resolve(undefined);
    await waitFor(() => expect(clients.at(0)?.isMutating()).toBe(0));
  }
});

test("an invoice field cannot take an open note editor away from the review step", async () => {
  activity = [{ month: "2026-10", purpose: "chat", uses: 1 }];
  await mountRefreshable(
    prefill([
      {
        code: "invoice_exemption_reason_missing",
        ...INVOICE_ISSUE_BLOCKERS.invoice_exemption_reason_missing,
        rule: "cz_vat_act_s29",
      },
    ]),
  );
  await screen.findByRole("switch", { name: "Note about AI" });
  await toggleAi();
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.common.edit);
  expect(
    screen.queryByRole("button", { name: messages.common.details }),
  ).toBeNull();
  await click(messages.common.cancel);
  expect(button(messages.billing.invoiceComposer.saveDraft)).toBeDefined();
});

test.each(["31/31", ""])(
  "a refused invoice date (%s) blocks the issue step until corrected",
  async (draft) => {
    await mountAtDetailsStep([]);
    const field = screen.getByRole("textbox", {
      name: messages.billing.invoices.invoiceDate,
    });
    await act(async () => {
      fireEvent.change(field, { target: { value: draft } });
    });
    await act(async () => {
      fireEvent.blur(field);
    });
    await click(messages.billing.invoiceComposer.continueToIssue);
    expect(field).toHaveProperty("value", draft);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(
      screen.queryByRole("button", {
        name: messages.billing.invoiceComposer.issueInvoice,
      }),
    ).toBeNull();
    await act(async () => {
      fireEvent.change(field, { target: { value: "2026-10-30" } });
    });
    await act(async () => {
      fireEvent.blur(field);
    });
    await click(messages.billing.invoiceComposer.continueToIssue);
    expect(button(messages.billing.invoiceComposer.issueInvoice)).toBeDefined();
  },
);
