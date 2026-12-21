import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/invoices/invoice-1",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, render, fireEvent, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { RecordPaymentDialog } = await import("./invoice-payments");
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

const openDialog = (kind: "payment" | "refund") => {
  const changes: boolean[] = [];
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  clients.push(client);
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
