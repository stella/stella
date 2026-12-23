import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { todayFor } from "@stll/time";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/invoices/invoice-1",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, render, fireEvent, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { invoiceByIdOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { formatCurrencyAmount } =
  await import("@/components/billing/format-currency");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { InvoicePaymentsSection, RecordPaymentDialog } =
  await import("./invoice-payments");
const WORKSPACE = "matter-1";
const INVOICE = "invoice-1";

const CURRENCY = "JPY";
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const openDialog = (
  kind: "payment" | "refund",
  timeZone = "UTC",
  settings: "cached" | "unread" = "cached",
) => {
  const changes: boolean[] = [];
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  clients.push(client);
  // The day comes from the organization's settings.
  for (const organizationId of settings === "cached"
    ? ["organization-1", "organization-2"]
    : []) {
    client.setQueryData(
      organizationSettingsKeys.byCaller({
        organizationId,
        userId: "billing-member",
      }),
      { timeZone },
    );
  }
  const props = {
    workspaceId: WORKSPACE,
    onOpenChange: (open: boolean) => {
      changes.push(open);
    },
  };
  const surface = (
    invoiceId: string,
    activeOrganizationId = "organization-1",
    open = true,
  ) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: "billing-member",
              activeOrganizationId,
              email: "member@example.test",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <RecordPaymentDialog
              kind={kind}
              {...props}
              open={open}
              invoiceId={invoiceId}
              currency={CURRENCY}
              outstandingAmount={5000}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(surface(INVOICE));
  return {
    changes,
    replaceTenant: () => view.rerender(surface(INVOICE, "organization-2")),
    replaceInvoice: () => view.rerender(surface("invoice-2")),
    reopen: () => {
      view.rerender(surface(INVOICE, "organization-1", false));
      view.rerender(surface(INVOICE));
    },
  };
};

test.each([
  { scenario: "same" },
  { scenario: "refund" },
  { scenario: "reopen" },
  { scenario: "changed" },
  { scenario: "invoice" },
  { scenario: "tenant" },
])(
  "a lost partial payment response retains only the original intent ($scenario)",
  async ({ scenario }) => {
    const calls: {
      key: string | null;
      path: string;
      body: unknown;
      capability: string | null;
    }[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        calls.push({
          key: request.headers.get("Idempotency-Key"),
          path: new URL(request.url).pathname,
          capability: request.headers.get(CAPABILITY_REQUEST_HEADER),
          body: await request.json(),
        });
        if (calls.length === 1) {
          throw new TypeError("Payment committed but response lost");
        }
        return Response.json({ id: "payment-1" });
      },
      { preconnect: originalFetch.preconnect },
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    try {
      const { changes, replaceInvoice, replaceTenant, reopen } = openDialog(
        scenario === "refund" ? "refund" : "payment",
      );
      const labels =
        scenario === "refund"
          ? messages.billing.refunds
          : messages.billing.invoices.payments;
      const reference = () =>
        screen.getByRole("textbox", { name: messages.common.reference });
      const submit = () => {
        fireEvent.change(
          screen.getByRole("textbox", {
            name: `${messages.billing.amount} (${CURRENCY})`,
          }),
          { target: { value: "1200" } },
        );
        fireEvent.click(
          screen.getByRole("button", {
            name: labels.record,
          }),
        );
      };
      const firstField = await screen.findByRole("textbox", {
        name: messages.common.reference,
      });
      fireEvent.change(firstField, { target: { value: "Receipt 1" } });
      submit();
      await waitFor(() => {
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            title: labels.unconfirmed,
          }),
        );
        expect(
          screen
            .getByRole("button", {
              name: labels.record,
            })
            .hasAttribute("disabled"),
        ).toBe(false);
      });
      expect(changes).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(firstField).toHaveProperty("value", "Receipt 1");
      if (scenario === "invoice") {
        replaceInvoice();
      }
      if (scenario === "tenant") {
        replaceTenant();
      }
      if (scenario === "reopen") {
        reopen();
      }
      if (
        scenario === "invoice" ||
        scenario === "tenant" ||
        scenario === "reopen"
      ) {
        expect(reference()).toHaveProperty("value", "");
        fireEvent.change(reference(), { target: { value: "Receipt 1" } });
      }
      if (scenario === "changed") {
        fireEvent.change(reference(), { target: { value: "Receipt 2" } });
      }
      submit();
      await waitFor(() => expect(changes).toEqual([false]));
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.key).toBeTruthy();
        expect(call.capability).toBe("invoices.payments.create");
        expect(call.body).toMatchObject({ amount: 1200 });
      }
      const first = calls.at(0);
      const second = calls.at(1);
      if (
        scenario === "same" ||
        scenario === "refund" ||
        scenario === "reopen"
      ) {
        expect(second).toEqual(first);
      } else {
        expect(second?.key).not.toBe(first?.key);
      }
      expect(second?.path === first?.path).toBe(scenario !== "invoice");
    } finally {
      toast.mockRestore();
    }
  },
);

// The two zones are a day or more apart, so one always differs from the device.
test.each(["Pacific/Kiritimati", "Pacific/Pago_Pago"])(
  "a payment is dated by the organization's day (%s)",
  async (timeZone) => {
    const bodies: unknown[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        bodies.push(await request.json());
        return Response.json({ id: "payment-1" });
      },
      { preconnect: originalFetch.preconnect },
    );
    const dayBefore = todayFor(timeZone).toString();
    const { changes } = openDialog("payment", timeZone);
    fireEvent.click(
      await screen.findByRole("button", {
        name: messages.billing.invoices.payments.record,
      }),
    );
    await waitFor(() => expect(changes).toEqual([false]));
    expect([dayBefore, todayFor(timeZone).toString()]).toContain(
      v.parse(v.object({ paidOn: v.string() }), bodies.at(0)).paidOn,
    );
  },
);

test("a payment opened before the organization's settings are read starts on its day", async () => {
  const timeZone = "Pacific/Kiritimati";
  const bodies: unknown[] = [];
  const answer = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      if (request.method === "GET") {
        return await answer.promise;
      }
      bodies.push(await request.json());
      return Response.json({ id: "payment-1" });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { record } = messages.billing.invoices.payments;
  const dayBefore = todayFor(timeZone).toString();
  const { changes } = openDialog("payment", timeZone, "unread");
  await screen.findByRole("status");
  expect(screen.queryAllByRole("button", { name: record })).toHaveLength(0);

  answer.resolve(Response.json({ timeZone }));
  fireEvent.click(await screen.findByRole("button", { name: record }));
  await waitFor(() => expect(changes).toEqual([false]));
  expect([dayBefore, todayFor(timeZone).toString()]).toContain(
    v.parse(v.object({ paidOn: v.string() }), bodies.at(0)).paidOn,
  );
});

const checkPaymentCorrection = async (reply: "received" | "lost") => {
  type Detail = Parameters<typeof InvoicePaymentsSection>[0]["invoice"];
  const deposit = {
    id: toSafeId<"invoicePayment">("deposit"),
    invoiceId: toSafeId<"invoice">(INVOICE),
    amount: cents(3500),
    reference: "Deposit",
    paidOn: "2026-01-05",
    method: "bank_transfer",
    note: null,
    recordedBy: toSafeId<"user">("recorder"),
    createdAt: "2026-01-05T09:00:00.000Z",
    voidedAt: null,
    voidedBy: null,
  } satisfies Detail["payments"][number];
  const settlement = {
    ...deposit,
    id: toSafeId<"invoicePayment">("settlement"),
    reference: "Settlement",
    amount: cents(10_000),
    paidOn: "2026-01-06",
    createdAt: "2026-01-06T09:00:00.000Z",
  };
  const receipt = {
    ...settlement,
    voidedAt: "2026-01-07T09:00:00.000Z",
    voidedBy: toSafeId<"user">("owner"),
  };
  const paid = {
    status: "paid",
    currency: "USD",
    paidAmount: cents(13_500),
    outstandingAmount: cents(0),
    documentType: "invoice",
    refundLimit: null,
    payments: [deposit, settlement],
  } satisfies Detail;
  const reopened = {
    status: "sent",
    currency: "USD",
    paidAmount: deposit.amount,
    outstandingAmount: settlement.amount,
    documentType: "invoice",
    refundLimit: null,
    payments: [deposit, receipt],
  } satisfies Detail;

  const path = `/v1/invoices/${WORKSPACE}/${INVOICE}`;
  const writeTarget = (request: Request) => ({
    method: request.method,
    path: new URL(request.url).pathname,
    capability: request.headers.get(CAPABILITY_REQUEST_HEADER),
  });
  const writes: ReturnType<typeof writeTarget>[] = [];
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      if (request.method === "GET") {
        reads.push(new URL(request.url).pathname);
        return Response.json(writes.length === 2 ? reopened : paid);
      }
      writes.push(writeTarget(request));
      if (writes.length === 1) {
        return Response.json({ message: "Payment unchanged" }, { status: 503 });
      }
      if (reply === "lost") {
        throw new TypeError("Payment voided but response lost");
      }
      return Response.json(receipt);
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  const Payments = () => {
    const { data } = useQuery(invoiceByIdOptions(WORKSPACE, INVOICE));
    return data ? (
      <InvoicePaymentsSection
        workspaceId={WORKSPACE}
        invoiceId={INVOICE}
        invoice={data}
        canUpdate
        onRecord={() => expect.unreachable("Recording a payment during a void")}
      />
    ) : null;
  };
  const labels = messages.billing.invoices.payments;
  const balance = (detail: Detail) =>
    labels.summary
      .replace("{paid}", () =>
        formatCurrencyAmount(detail.paidAmount, detail.currency),
      )
      .replace("{outstanding}", () =>
        formatCurrencyAmount(detail.outstandingAmount, detail.currency),
      );
  const confirmSettlement = async () => {
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: labels.void }));
  };
  const expected = {
    method: "POST",
    path: `${path}/payments/${settlement.id}/void`,
    capability: "invoices.payments.void",
  };
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  try {
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en-GB" timeZone="UTC">
            <Payments />
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    await screen.findByText(balance(paid));
    const row = screen.getByRole("row", { name: /Settlement/u });
    fireEvent.click(within(row).getByRole("button", { name: labels.void }));
    await confirmSettlement();
    // The question stays open with the refusal, for the same payment.
    const refused = await screen.findByRole("alertdialog");
    expect((await within(refused).findByRole("alert")).textContent).toBe(
      messages.common.somethingWentWrong,
    );
    expect(toast).not.toHaveBeenCalled();
    expect(writes).toEqual([expected]);
    await waitFor(() => expect(reads).toEqual([path, path]));
    expect(screen.getByText(balance(paid))).toBeTruthy();
    await confirmSettlement();
    await screen.findByText(balance(reopened));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );
    expect(writes).toEqual([expected, expected]);
    expect(reads).toEqual([path, path, path]);
    expect(screen.getByRole("button", { name: labels.record })).toBeTruthy();
    expect(
      within(screen.getByRole("row", { name: /Settlement/u })).queryByRole(
        "button",
        { name: labels.void },
      ),
    ).toBeNull();
    expect(
      within(screen.getByRole("row", { name: /Deposit/u })).getByRole(
        "button",
        { name: labels.void },
      ),
    ).toBeTruthy();
  } finally {
    toast.mockRestore();
  }
};

test("voiding a selected payment reports refusal, retries the same row and reloads the invoice balance", async () => {
  await checkPaymentCorrection("received");
});

test("voiding a selected payment reloads the balance even when the confirmation response is lost", async () => {
  await checkPaymentCorrection("lost");
});
