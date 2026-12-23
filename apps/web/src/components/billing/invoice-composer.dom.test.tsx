import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import { INVOICE_ISSUE_BLOCKERS } from "@stll/api-contract/billing";
import type { InvoiceIssueBlocker } from "@stll/api-contract/billing";
import { contactBillingAddressSchema } from "@stll/api-contract/contact-write";
import type { ContactBillingAddress } from "@stll/api-contract/contact-write";
import { missingInvoiceAddressFields } from "@stll/api-contract/invoice-address";
import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { InvoicePrefill } from "@/lib/workspaces/queries/invoices";

GlobalRegistrator.register({ url: "http://localhost:3000/invoices/new" });

const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { createRootRoute, createRouter, createMemoryHistory, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { toSafeId } = await import("@/lib/safe-id");
const { invoiceByIdOptions, invoicePrefillOptions } =
  await import("@/lib/workspaces/queries/invoices");

const WORKSPACE_ID = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000021",
);
const ENTRY_ID = toSafeId<"timeEntry">("00000000-0000-4000-8000-000000000022");
const INVOICE_ID = toSafeId<"invoice">("00000000-0000-4000-8000-000000000023");
const INVOICE_NUMBER = "2026-0042";
const CLIENT_ID = toSafeId<"contact">("00000000-0000-4000-8000-000000000025");

const USER = {
  activeOrganizationId: "00000000-0000-4000-8000-000000000026",
  email: "lawyer@example.test",
  id: "user-lawyer",
  image: null,
  name: "Lawyer",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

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
const EXEMPTION_REASON_MISSING = {
  code: "invoice_exemption_reason_missing",
  ...INVOICE_ISSUE_BLOCKERS.invoice_exemption_reason_missing,
  rule: "pl_vat_act_art106e",
} as const satisfies InvoiceIssueBlocker;
const BUYER_VAT_ID_MISSING = {
  code: "invoice_buyer_vat_id_missing",
  ...INVOICE_ISSUE_BLOCKERS.invoice_buyer_vat_id_missing,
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
/** When the issue request loses its reply. */
let lostReply: "before_commit" | "after_commit" | null = null;
/** What the person gets in place of the lost reply. */
let lostAs: "connection" | "crash" = "connection";
/** Someone else voids the invoice as soon as it is issued. */
let voidedOnceIssued = false;
let invoiceStatus: "draft" | "finalized" | "void" = "draft";
let invoiceReadable = true;
let holdDraft: Promise<void> | undefined;
/** The client's billing address as the server stores it. */
let clientAddress: ContactBillingAddress | null = null;
let refuseAddress = false;
let createdWith: unknown = null;
const requests: string[] = [];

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

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    requests.push(`${request.method} ${path}`);
    if (
      request.method === "PUT" &&
      path.endsWith(`/invoices/${WORKSPACE_ID}`)
    ) {
      await holdDraft;
      createdWith = await request.json();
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
      if (!invoiceReadable) {
        throw new TypeError("Connection lost while reading the invoice");
      }
      return Response.json({
        id: INVOICE_ID,
        status: invoiceStatus,
        invoiceNumber: invoiceStatus === "draft" ? null : INVOICE_NUMBER,
        totalAmount: 20_000,
        currency: "EUR",
        dueDate: "2026-11-13",
      });
    }
    if (path.endsWith(`/invoices/${WORKSPACE_ID}/prefill`)) {
      return Response.json(
        prefill(
          missingInvoiceAddressFields(clientAddress ?? {}).length === 0
            ? []
            : [BUYER_ADDRESS_MISSING],
        ),
      );
    }
    if (path.endsWith(`/contacts/${CLIENT_ID}`)) {
      if (request.method === "GET") {
        return Response.json({
          id: CLIENT_ID,
          organizationId: USER.activeOrganizationId,
          type: "organization",
          displayName: "Northwind Shipping",
          prefix: null,
          firstName: null,
          middleName: null,
          lastName: null,
          suffix: null,
          organizationName: "Northwind Shipping",
          notes: null,
          emails: [],
          phones: [],
          addresses: null,
          tags: null,
          metadata: { version: 1, dataBoxes: [], customFields: [] },
          color: null,
          registrationNumber: null,
          taxId: null,
          vatId: null,
          vatPayer: null,
          invoiceLanguage: null,
          timeBillingFormat: "categories",
          bankAccounts: null,
          billingAddress: clientAddress,
          defaultHourlyRate: null,
          currency: null,
          paymentTermDays: null,
          originatingAttorneyId: null,
          responsibleAttorneyId: null,
          originatingAttorney: null,
          responsibleAttorney: null,
          dateOfBirth: null,
          nationalityCodes: [],
          sanctionsMonitoringMode: "included",
          externalSource: null,
          externalId: null,
          externalChangeKey: null,
          importedAt: null,
          createdBy: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          clientMatterCount: 0,
          clientMatters: [],
          partyCount: 0,
          partyMatters: [],
        });
      }
      if (refuseAddress) {
        return Response.json({ message: "Refused" }, { status: 500 });
      }
      clientAddress = v.parse(
        v.object({ billingAddress: contactBillingAddressSchema }),
        await request.json(),
      ).billingAddress;
      return Response.json({ id: CLIENT_ID });
    }
    return panic("Unexpected invoice composer request", {
      method: request.method,
      path,
    });
  },
  { preconnect: () => undefined },
);

const { rootKeys } = await import("@/lib/auth-queries");
const { BillingAddressDialog } = await import("./billing-address-dialog");
const { InvoiceComposer } = await import("./invoice-composer");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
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
  lostAs = "connection";
  voidedOnceIssued = false;
  invoiceStatus = "draft";
  invoiceReadable = true;
  clientAddress = null;
  refuseAddress = false;
  requests.length = 0;
  resetUserErrorReportDedupeForTests();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mountComposer = async (
  Page: () => ReactNode,
  role: "external" | "member" = "member",
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(rootKeys.role, role);
  const root = createRootRoute({ component: Page });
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
          <ToastProvider closeLabel="Close notification">
            <AuthenticatedUserProvider user={USER}>
              <RouterProvider router={router} />
            </AuthenticatedUserProvider>
          </ToastProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const mountAtDetailsStep = async (issueBlockers: InvoiceIssueBlocker[]) => {
  await mountComposer(() => (
    <InvoiceComposer
      pendingApprovalCount={0}
      prefill={prefill(issueBlockers)}
      workspaceId={WORKSPACE_ID}
    />
  ));
  await click(messages.billing.invoiceComposer.continueToDetails);
};

const mountAtIssueStep = async (issueBlockers: InvoiceIssueBlocker[]) => {
  await mountAtDetailsStep(issueBlockers);
  await click(messages.billing.invoiceComposer.continueToIssue);
};

/** The composer over the prefill it reads, as the new-invoice page has it. */
const StoredPrefillComposer = () => {
  const { data } = useQuery(invoicePrefillOptions(WORKSPACE_ID));
  return data === undefined ? null : (
    <InvoiceComposer
      pendingApprovalCount={0}
      prefill={data}
      workspaceId={WORKSPACE_ID}
    />
  );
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
  ).toBe("/settings/organization/number-series");
  expect(
    screen
      .getByRole("button", {
        name: messages.billing.invoiceComposer.issueInvoice,
        description: messages.errors.apiCodes.invoiceNumberSeriesMissing,
      })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  // The work is not lost: a draft still saves.
  expect(button(messages.billing.invoiceComposer.saveDraft).disabled).toBe(
    false,
  );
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
      .getByRole("link", { name: messages.admin.billingProfiles })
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
  await mountAtDetailsStep([
    SELLER_VAT_ID_MISSING,
    BUYER_ADDRESS_MISSING,
    BUYER_VAT_ID_MISSING,
  ]);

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
  expect(button(messages.contacts.communication.addAddress).disabled).toBe(
    false,
  );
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
    invoiceByIdOptions(WORKSPACE_ID, INVOICE_ID),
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

test("the client's address is typed over the invoice, which can then be issued", async () => {
  await mountComposer(StoredPrefillComposer);
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.contacts.communication.addAddress);

  const { billingAddressCity, billingAddressLine1 } = messages.contacts.fields;
  const type = (field: HTMLElement, value: string) =>
    fireEvent.change(field, { target: { value } });
  const street = await screen.findByRole("textbox", {
    name: billingAddressLine1,
  });
  type(street, "Dlouhá 14");
  type(screen.getByRole("textbox", { name: billingAddressCity }), "Brno");
  requests.length = 0;
  await click(messages.common.save);
  // The part still missing says so at its own field, and only there.
  const country = screen.getByRole("textbox", {
    name: messages.common.country,
  });
  await waitFor(() =>
    expect(country.getAttribute("aria-invalid")).toBe("true"),
  );
  expect(
    [...document.querySelectorAll('[data-slot="field-error"]')].map((error) =>
      error.closest('[data-slot="field"]')?.contains(country),
    ),
  ).toEqual([true]);
  expect(requests).toEqual([]);

  type(country, "  ");
  await click(messages.common.save);
  await waitFor(() =>
    expect(country.closest('[data-slot="field"]')?.textContent).toContain(
      messages.common.required,
    ),
  );
  expect(toastText("title")).toEqual([]);
  expect(requests).toEqual([]);

  type(screen.getByRole("textbox", { name: messages.common.country }), "CZ");
  refuseAddress = true;
  await click(messages.common.save);
  await waitFor(() =>
    expect(requests).toEqual([`POST /v1/contacts/${CLIENT_ID}`]),
  );
  await waitFor(() =>
    expect(button(messages.common.save).disabled).toBe(false),
  );
  expect(clientAddress).toBeNull();
  expect(
    screen.getByRole("textbox", { name: billingAddressLine1 }),
  ).toHaveProperty("value", "Dlouhá 14");

  refuseAddress = false;
  await click(messages.common.save);
  // The refusal's toast is a dialog too: look for the field.
  await waitFor(() =>
    expect(
      screen.queryByRole("textbox", { name: billingAddressLine1 }) === null,
    ).toBe(true),
  );
  expect(clientAddress).toEqual({
    line1: "Dlouhá 14",
    city: "Brno",
    country: "CZ",
  });
  // Still the issue step, now without a reason to wait.
  expect(
    screen.getByText(messages.billing.invoiceComposer.readyTitle),
  ).toBeDefined();

  await click(messages.billing.invoiceComposer.issueInvoice);
  await waitFor(() => expect(invoiceStatus).toBe("finalized"));
});

test("an address someone else saved meanwhile is not overwritten from the invoice", async () => {
  await mountComposer(StoredPrefillComposer);
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);
  await click(messages.contacts.communication.addAddress);
  const { billingAddressCity, billingAddressLine1 } = messages.contacts.fields;
  const field = async (name: string) =>
    await screen.findByRole("textbox", { name });
  const type = async (name: string, value: string) =>
    fireEvent.change(await field(name), { target: { value } });
  await type(billingAddressLine1, "Dlouhá 14");
  await type(billingAddressCity, "Brno");
  await type(messages.common.country, "CZ");

  const theirs = { line1: "Krátká 3", city: "Olomouc", country: "CZ" };
  clientAddress = theirs;
  requests.length = 0;
  await act(async () => {
    await clients.at(-1)?.invalidateQueries();
  });

  expect((await screen.findByRole("alert")).textContent).toContain(
    messages.errors.apiCodes.versionConflict,
  );
  expect(await field(billingAddressLine1)).toHaveProperty("value", "Dlouhá 14");
  expect(
    button(messages.common.save).getAttribute("aria-disabled") === "true" ||
      button(messages.common.save).disabled,
  ).toBe(true);

  await click(messages.common.reload);
  expect(await field(billingAddressLine1)).toHaveProperty("value", "Krátká 3");
  expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
  expect(clientAddress).toEqual(theirs);
});

test("someone who may not change contacts is told who can add the client's address", async () => {
  await mountComposer(StoredPrefillComposer, "external");
  await click(messages.billing.invoiceComposer.continueToDetails);
  await click(messages.billing.invoiceComposer.continueToIssue);

  const reason = screen
    .getAllByRole("listitem")
    .find((item) =>
      item.textContent.includes(
        messages.errors.apiCodes.invoiceBuyerAddressMissing,
      ),
    );
  expect(reason?.textContent).toContain(
    messages.contacts.billing.askAdministrator,
  );
  expect(
    screen.queryByRole("button", {
      name: messages.contacts.communication.addAddress,
    }) === null,
  ).toBe(true);
});

test("the address dialog itself cannot be filled in without the right to change contacts", async () => {
  await mountComposer(
    () => (
      <BillingAddressDialog
        contactId={CLIENT_ID}
        onOpenChange={() => undefined}
        onSaved={async () => undefined}
        open
      />
    ),
    "external",
  );
  const street = await screen.findByRole("textbox", {
    name: messages.contacts.fields.billingAddressLine1,
  });
  expect(street.closest("fieldset")).toHaveProperty("disabled", true);
  requests.length = 0;
  await click(messages.common.save);
  expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
});

test("a missing exemption reason is typed where the reason says so, and the invoice can then be issued", async () => {
  await mountAtIssueStep([EXEMPTION_REASON_MISSING]);
  expect(
    screen.getByText(messages.billing.invoiceComposer.notReadyTitle),
  ).toBeDefined();

  // The step above and the reason's own link both lead there.
  const link = screen
    .getAllByRole("button", { name: messages.common.details })
    .find((element) => element.closest("li") !== null);
  await act(async () => {
    link?.click();
  });
  const reason = screen.getByRole("textbox", {
    name: messages.eInvoice.exemptionReason,
  });
  await act(async () => {
    fireEvent.change(reason, { target: { value: "art. 43 ust. 1 pkt 29" } });
  });
  expect(
    screen.queryByText(messages.errors.apiCodes.invoiceExemptionReasonMissing),
  ).toBeNull();

  await click(messages.billing.invoiceComposer.continueToIssue);
  expect(
    screen.getByText(messages.billing.invoiceComposer.readyTitle),
  ).toBeDefined();
  await click(messages.billing.invoiceComposer.issueInvoice);
  await screen.findByText(ISSUED_TITLE);
  expect(createdWith).toMatchObject({
    exemptionReason: "art. 43 ust. 1 pkt 29",
  });
});

test("an invoice that needs no exemption reason does not ask for one", async () => {
  await mountAtDetailsStep([SELLER_VAT_ID_MISSING]);
  expect(
    screen.queryByRole("textbox", { name: messages.eInvoice.exemptionReason }),
  ).toBeNull();
});
