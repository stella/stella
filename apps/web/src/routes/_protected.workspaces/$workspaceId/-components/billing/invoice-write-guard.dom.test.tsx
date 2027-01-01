import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/invoices/invoice-1",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, render, fireEvent, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { AdvanceDeductionDialog } = await import("./advance-deduction-dialog");
const { invoicesKeys } = await import("@/lib/workspaces/queries/invoices");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { RecordPaymentDialog } = await import("./invoice-payments");
const { formatCurrencyAmount } =
  await import("@/components/billing/format-currency");
const WORKSPACE = "matter-1";
const INVOICE = "invoice-1";
const ADVANCE = "advance-1";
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

const cases = [{ kind: "payment" }, { kind: "deduction" }] as const;
const openDialog = (
  kind: (typeof cases)[number]["kind"] | "unlisted",
  readAmount?: () => Promise<number>,
) => {
  const changes: boolean[] = [];
  const bubbles: string[] = [];
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  clients.push(client);
  // The day comes from the organization's settings; no test here reads them.
  for (const organizationId of ["organization-1", "organization-2"]) {
    client.setQueryData(
      organizationSettingsKeys.byCaller({
        organizationId,
        userId: "billing-member",
      }),
      { timeZone: "UTC" },
    );
  }
  const props = {
    workspaceId: WORKSPACE,
    open: true,
    onOpenChange: (open: boolean) => {
      changes.push(open);
    },
  };
  const invoice = (id: string, amount: number) => ({
    id,
    currency: CURRENCY,
    totalAmount: 4000 - amount,
    totals: { grossAmountMinor: 4000 - amount },
    advanceDeductions: [{ advanceInvoiceId: ADVANCE, amount }],
  });
  const readById = (id: string) => async () =>
    invoice(id, readAmount ? await readAmount() : 2000);
  const Deduction = ({ id }: { id: string }) => {
    const detail = useQuery({
      queryKey: invoicesKeys.byId(WORKSPACE, id),
      initialData: () => invoice(id, 2000),
      queryFn: readById(id),
      staleTime: Infinity,
      retry: false,
    });
    return (
      <AdvanceDeductionDialog
        {...props}
        detail={detail}
        grant={ownerGrant(BILLING_MATTER_READ_PERMISSION)}
        advances={
          kind === "unlisted"
            ? []
            : [
                {
                  id: ADVANCE,
                  invoiceNumber: "ADV-1",
                  invoiceDate: "2026-01-03",
                  paidAmount: 5000,
                  deductedAmount: 0,
                  deductibleAmount: 5000,
                },
              ]
        }
      />
    );
  };
  const surface = (invoiceId: string) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <div
            onSubmit={(event) => {
              event.preventDefault();
              bubbles.push("submit");
            }}
          >
            {kind === "payment" ? (
              <AuthenticatedUserProvider
                user={{
                  id: "billing-member",
                  activeOrganizationId: "organization-1",
                  email: "member@example.test",
                  image: null,
                  name: "Member",
                  preferredName: null,
                  timezoneId: "UTC",
                  wordEditShortcut: null,
                }}
              >
                <RecordPaymentDialog
                  invoiceDate="2026-01-03"
                  kind="payment"
                  {...props}
                  invoiceId={invoiceId}
                  currency={CURRENCY}
                  outstandingAmount={5000}
                />
              </AuthenticatedUserProvider>
            ) : (
              <Deduction id={invoiceId} />
            )}
          </div>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(surface(INVOICE));
  return {
    changes,
    bubbles,
    client,
    replaceInvoice: (invoiceId = "invoice-2", deductionAmount?: number) => {
      if (deductionAmount !== undefined) {
        client.setQueryData(
          invoicesKeys.byId(WORKSPACE, invoiceId),
          invoice(invoiceId, deductionAmount),
        );
      }
      view.rerender(surface(invoiceId));
    },
  };
};

const deferWrites = () => {
  const first = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  const calls: {
    method: string;
    replayKey: string | null;
    capability: string | null;
    body: unknown;
  }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      calls.push({
        method: request.method,
        replayKey: request.headers.get("Idempotency-Key"),
        capability: request.headers.get(CAPABILITY_REQUEST_HEADER),
        body: await request.json(),
      });
      return await (calls.length === 1 ? first.promise : retry.promise);
    },
    { preconnect: originalFetch.preconnect },
  );
  return { calls, first, retry };
};

const attemptDismissals = () => {
  const dialog = screen.getByRole("dialog");
  const backdrop = document.querySelector('[data-slot="dialog-backdrop"]');
  if (!backdrop) {
    throw new TypeError("Missing dialog backdrop");
  }
  for (const pointerId of [1, 2]) {
    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    fireEvent.pointerDown(backdrop, {
      button: 0,
      pointerId,
      pointerType: "mouse",
    });
    fireEvent.mouseDown(backdrop, { button: 0 });
    fireEvent.mouseUp(backdrop, { button: 0 });
    fireEvent.click(backdrop);
  }
};

test.each(cases)(
  "a pending %o holds its fields through refusal and corrected retry",
  async ({ kind }) => {
    const { calls, first, retry } = deferWrites();
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    try {
      const { changes, bubbles } = openDialog(kind);
      const payment = kind === "payment";
      const field = await screen.findByRole("textbox", {
        name: payment ? messages.common.reference : /ADV-1/u,
      });
      const submit = screen.getByRole("button", {
        name: payment
          ? messages.billing.invoices.payments.record
          : messages.billing.invoices.deduction.save,
      });
      const cancel = screen.getByRole("button", {
        name: messages.common.cancel,
      });
      const type = async (value: string) => {
        await act(async () => {
          fireEvent.change(field, { target: { value } });
        });
      };
      const expectedWrite = (value: string) => ({
        method: payment ? "POST" : "PATCH",
        replayKey: payment ? expect.stringMatching(/\S/u) : null,
        capability: payment ? "invoices.payments.create" : "invoices.update",
        body: payment
          ? expect.objectContaining({
              amount: 5000,
              method: "bank_transfer",
              reference: value,
            })
          : {
              advanceDeductions: [
                { advanceInvoiceId: ADVANCE, amount: Number(value) },
              ],
            },
      });
      const firstValue = payment ? "TX-1" : "1500";
      const nextValue = payment ? "TX-2" : "1250";
      await type(firstValue);
      act(() => {
        fireEvent.click(submit);
        fireEvent.click(submit);
      });
      await waitFor(() => expect(calls).toEqual([expectedWrite(firstValue)]));
      const fields = field.closest("fieldset");
      expect(fields?.matches(":disabled")).toBe(true);
      expect(fields?.hasAttribute("inert")).toBe(true);
      expect(submit.getAttribute("aria-busy")).toBe("true");
      expect(submit.closest("[inert]")).toBeNull();
      expect(screen.getByRole("heading").closest("[inert]")).toBeNull();
      fireEvent.click(cancel);
      fireEvent.click(cancel);
      attemptDismissals();
      if (payment) {
        const form = field.closest("form");
        if (!form) {
          throw new TypeError("Payment form is missing");
        }
        fireEvent.submit(form);
        expect(bubbles).toEqual([]);
      }
      expect(changes).toEqual([]);
      first.resolve(
        Response.json(
          { code: "invoice_not_draft", message: "Refused" },
          { status: 409 },
        ),
      );
      await waitFor(() => expect(fields?.matches(":disabled")).toBe(false));
      expect(fields?.hasAttribute("inert")).toBe(false);
      expect(toast).toHaveBeenCalledTimes(1);
      expect(changes).toEqual([]);
      expect(field).toHaveProperty("value", firstValue);
      await type(nextValue);
      fireEvent.click(submit);
      await waitFor(() =>
        expect(calls).toEqual([
          expectedWrite(firstValue),
          expectedWrite(nextValue),
        ]),
      );
      expect(fields?.matches(":disabled")).toBe(true);
      expect(changes).toEqual([]);
      retry.resolve(Response.json({ id: INVOICE }));
      await waitFor(() => expect(changes).toEqual([false]));
    } finally {
      toast.mockRestore();
    }
  },
);

test.each(cases)(
  "a late %o success does not close a replacement invoice",
  async ({ kind }) => {
    const { calls, first } = deferWrites();
    const { client, changes, replaceInvoice } = openDialog(kind);
    const payment = kind === "payment";
    const invalidate = spyOn(client, "invalidateQueries");
    try {
      const name = payment ? messages.common.reference : /ADV-1/u;
      const oldField = await screen.findByRole("textbox", { name });
      const submit = screen.getByRole("button", {
        name: payment
          ? messages.billing.invoices.payments.record
          : messages.billing.invoices.deduction.save,
      });
      fireEvent.change(oldField, {
        target: { value: payment ? "TX-1" : "1500" },
      });
      fireEvent.click(submit);
      await waitFor(() => expect(calls).toHaveLength(1));
      replaceInvoice();
      const nextField = await screen.findByRole("textbox", { name });
      expect(nextField === oldField).toBe(false);
      const corrected = payment ? "TX-2" : "1250";
      fireEvent.change(nextField, { target: { value: corrected } });
      first.resolve(Response.json({ id: INVOICE }));
      await waitFor(() => {
        expect(invalidate).toHaveBeenCalled();
        expect(client.isMutating()).toBe(0);
      });
      expect(changes).toEqual([]);
      expect(nextField).toHaveProperty("value", corrected);
    } finally {
      invalidate.mockRestore();
    }
  },
);

test("submitting with a payment picker open closes its portal through refusal", async () => {
  const { first, calls } = deferWrites();
  const { bubbles } = openDialog("payment");
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  try {
    const reference = await screen.findByRole("textbox", {
      name: messages.common.reference,
    });
    const form = reference.closest("form");
    if (!form) {
      throw new TypeError("Payment form is missing");
    }
    const picker = screen.getByRole("combobox", {
      name: messages.billing.invoices.payments.method,
    });
    fireEvent.mouseDown(picker, { button: 0 });
    await waitFor(() =>
      expect(picker.getAttribute("aria-expanded")).toBe("true"),
    );
    fireEvent.submit(form);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(picker.getAttribute("aria-expanded")).toBe("false");
    expect(bubbles).toEqual([]);
    first.resolve(Response.json({ message: "Refused" }, { status: 409 }));
    await waitFor(() =>
      expect(reference.closest("fieldset")?.disabled).toBe(false),
    );
    expect(picker.getAttribute("aria-expanded")).toBe("false");
  } finally {
    toast.mockRestore();
  }
});

test("an unlisted advance warns before clearing and never shows a projected balance", async () => {
  const { calls, first } = deferWrites();
  const { changes } = openDialog("unlisted");
  const labels = messages.billing.invoices.deduction;
  expect(await screen.findByText(labels.unlisted)).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  expect(calls).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: labels.save }));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls.at(0)?.body).toEqual({ advanceDeductions: [] });
  first.resolve(Response.json({ id: INVOICE }));
  await waitFor(() => expect(changes).toEqual([false]));
});

test("the replacement preview reports a gross excess before saving and clears on invalid input", async () => {
  const { calls } = deferWrites();
  openDialog("deduction");
  const field = await screen.findByRole("textbox", { name: /ADV-1/u });
  const enter = async (value: string) => {
    await act(async () => {
      fireEvent.change(field, { target: { value } });
    });
  };
  const labels = messages.billing.invoices.deduction;
  const save = screen.getByRole("button", { name: labels.save });
  const shown = (amount: number) =>
    labels.projected.replace("{amount}", () =>
      formatCurrencyAmount(amount, CURRENCY),
    );
  expect(screen.getByRole("status").textContent).toBe(shown(2000));
  await enter("4001");
  expect(screen.getByRole("status").textContent).toBe(
    labels.overTotal.replace("{amount}", () =>
      formatCurrencyAmount(1, CURRENCY),
    ),
  );
  expect(isDisabledControl(save)).toBe(true);
  await act(async () => {
    fireEvent.click(save);
  });
  expect(calls).toHaveLength(0);
  await enter("4000");
  expect(screen.getByRole("status").textContent).toBe(shown(0));
  expect(isDisabledControl(save)).toBe(false);
  await enter("5001");
  expect(screen.queryByRole("status")).toBeNull();
  expect(isDisabledControl(save)).toBe(true);
});

test("a refreshed deduction replaces a reverted choice but keeps a real edit", async () => {
  const { calls, first } = deferWrites();
  const { replaceInvoice, changes } = openDialog("deduction");
  const field = await screen.findByRole("textbox", { name: /ADV-1/u });
  fireEvent.change(field, { target: { value: "1500" } });
  replaceInvoice(INVOICE, 2500);
  expect(field).toHaveProperty("value", "1500");
  fireEvent.change(field, { target: { value: "2500" } });
  replaceInvoice(INVOICE, 3000);
  await waitFor(() =>
    expect(field instanceof HTMLInputElement && field.value).toBe("3000"),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.billing.invoices.deduction.save,
    }),
  );
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls.at(0)?.body).toEqual({
    advanceDeductions: [{ advanceInvoiceId: ADVANCE, amount: 3000 }],
  });
  first.resolve(Response.json({ id: INVOICE }));
  await waitFor(() => expect(changes).toEqual([false]));
});

test("a reopened deduction requires a successful detail read after a failed refresh", async () => {
  const { calls, first, retry } = deferWrites();
  const recovered = Promise.withResolvers<number>();
  let unavailable = true;
  const { client, changes, replaceInvoice } = openDialog(
    "deduction",
    async () => {
      if (unavailable) {
        throw new TypeError("Detail unavailable");
      }
      return await recovered.promise;
    },
  );
  const field = await screen.findByRole("textbox", { name: /ADV-1/u });
  const save = () =>
    screen.getByRole("button", {
      name: messages.billing.invoices.deduction.save,
    });
  fireEvent.change(field, { target: { value: "1500" } });
  fireEvent.click(save());
  await waitFor(() => expect(calls).toHaveLength(1));
  replaceInvoice();
  replaceInvoice(INVOICE);
  first.resolve(Response.json({ id: INVOICE }));
  const refresh = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(changes).toEqual([]);
  expect(screen.queryByRole("textbox", { name: /ADV-1/u })).toBeNull();
  fireEvent.click(save());
  expect(calls).toHaveLength(1);
  unavailable = false;
  fireEvent.click(refresh);
  await waitFor(() => expect(client.isFetching()).toBe(1));
  fireEvent.click(save());
  expect(calls).toHaveLength(1);
  recovered.resolve(1500);
  const updated = await screen.findByRole("textbox", { name: /ADV-1/u });
  expect(updated).toHaveProperty("value", "1500");
  fireEvent.click(save());
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls.at(1)?.body).toEqual({
    advanceDeductions: [{ advanceInvoiceId: ADVANCE, amount: 1500 }],
  });
  retry.resolve(Response.json({ id: INVOICE }));
  await waitFor(() => expect(changes).toEqual([false]));
});

test("deductions stay locked until invoice refresh completes", async () => {
  const { calls, first } = deferWrites();
  const refresh = Promise.withResolvers<number>();
  const { client, changes } = openDialog(
    "deduction",
    async () => await refresh.promise,
  );
  try {
    const field = await screen.findByRole("textbox", { name: /ADV-1/u });
    const save = screen.getByRole("button", {
      name: messages.billing.invoices.deduction.save,
    });
    fireEvent.change(field, { target: { value: "1500" } });
    fireEvent.click(save);
    await waitFor(() => expect(calls).toHaveLength(1));
    first.resolve(Response.json({ id: INVOICE }));
    await waitFor(() => expect(client.isFetching()).toBe(1));
    expect(field.closest("fieldset")?.disabled).toBe(true);
    fireEvent.click(save);
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.cancel }),
    );
    attemptDismissals();
    expect(changes).toEqual([]);
    refresh.resolve(1500);
    await waitFor(() => expect(changes).toEqual([false]));
    expect(calls).toHaveLength(1);
  } finally {
    refresh.resolve(1500);
  }
});

test("a reopened deduction stays locked and submits the refreshed amount", async () => {
  const { calls, first, retry } = deferWrites();
  const refresh = Promise.withResolvers<number>();
  const { client, replaceInvoice, changes } = openDialog(
    "deduction",
    async () => await refresh.promise,
  );
  const field = await screen.findByRole("textbox", { name: /ADV-1/u });
  fireEvent.change(field, { target: { value: "1500" } });
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.billing.invoices.deduction.save,
    }),
  );
  await waitFor(() => expect(calls).toHaveLength(1));
  replaceInvoice();
  const other = await screen.findByRole("textbox", { name: /ADV-1/u });
  expect(other.closest("fieldset")?.disabled).toBe(false);
  replaceInvoice(INVOICE);
  const reopened = await screen.findByRole("textbox", { name: /ADV-1/u });
  expect(reopened === field).toBe(false);
  expect(reopened.closest("fieldset")?.disabled).toBe(true);
  expect(reopened).toHaveProperty("value", "2000");
  try {
    first.resolve(Response.json({ id: INVOICE }));
    await waitFor(() => expect(client.isFetching()).toBe(1));
    expect(reopened.closest("fieldset")?.disabled).toBe(true);
    refresh.resolve(1500);
    await waitFor(() =>
      expect(reopened.closest("fieldset")?.disabled).toBe(false),
    );
    expect(changes).toEqual([]);
    expect(reopened).toHaveProperty("value", "1500");
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.billing.invoices.deduction.save,
      }),
    );
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.at(1)?.body).toEqual({
      advanceDeductions: [{ advanceInvoiceId: ADVANCE, amount: 1500 }],
    });
    retry.resolve(Response.json({ id: INVOICE }));
    await waitFor(() => expect(changes).toEqual([false]));
  } finally {
    refresh.resolve(1500);
    retry.resolve(Response.json({ id: INVOICE }));
  }
});
