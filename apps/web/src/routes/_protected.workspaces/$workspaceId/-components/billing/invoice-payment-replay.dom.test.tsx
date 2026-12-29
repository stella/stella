import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { cents } from "@stll/money";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { todayFor } from "@stll/time";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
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
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { invoiceByIdOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { formatCurrencyAmount } =
  await import("@/components/billing/format-currency");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { useOrganizationToday } =
  await import("@/lib/organization/organization-today");
const { InvoicePaymentsSection, RecordPaymentDialog } =
  await import("./invoice-payments");
const WORKSPACE = "matter-1";
const INVOICE = "invoice-1";

const CURRENCY = "JPY";
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  globalThis.fetch = originalFetch;
  setSystemTime();
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Stays mounted beside the dialog, so the page's clock keeps running. */
const OrganizationDay = () => {
  const today = useOrganizationToday();
  return (
    <output data-testid="day">
      {today.type === "items" ? today.items : null}
    </output>
  );
};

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
    outstandingAmount = 5000,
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
            <OrganizationDay />
            <RecordPaymentDialog
              kind={kind}
              invoiceDate="2026-01-03"
              {...props}
              open={open}
              invoiceId={invoiceId}
              currency={CURRENCY}
              outstandingAmount={outstandingAmount}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(surface(INVOICE));
  return {
    changes,
    refreshLimit: (limit: number) =>
      view.rerender(surface(INVOICE, "organization-1", true, limit)),
    replaceTenant: () => view.rerender(surface(INVOICE, "organization-2")),
    replaceInvoice: () => view.rerender(surface("invoice-2")),
    close: () => view.rerender(surface(INVOICE, "organization-1", false)),
    open: () => view.rerender(surface(INVOICE)),
    reopen: () => {
      view.rerender(surface(INVOICE, "organization-1", false));
      view.rerender(surface(INVOICE));
    },
  };
};

test.each([
  { kind: "payment", label: messages.billing.invoices.payments.remainingAfter },
  { kind: "refund", label: messages.billing.refunds.remainingAfter },
] as const)(
  "a $kind previews the exact remainder without posting",
  async ({ kind, label }) => {
    const { changes } = openDialog(kind);
    const input = await screen.findByRole("textbox", {
      name: `${messages.billing.amount} (${CURRENCY})`,
    });
    const remainder = (amount: number) =>
      label.replace("{amount}", () => formatCurrencyAmount(amount, CURRENCY));
    const enter = (value: string) =>
      fireEvent.change(input, { target: { value } });
    expect(screen.getByText(remainder(0))).toBeTruthy();
    enter("1200");
    expect(screen.getByText(remainder(3800))).toBeTruthy();
    for (const invalid of ["0", "1200.5", "5001", ""]) {
      enter(invalid);
      expect(screen.queryByText(remainder(3800))).toBeNull();
      expect(screen.queryByText(remainder(0))).toBeNull();
      enter("1200");
    }
    expect(changes).toEqual([]);
  },
);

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
      const remaining = labels.remainingAfter.replace("{amount}", () =>
        formatCurrencyAmount(3800, CURRENCY),
      );
      const reference = () =>
        screen.getByRole("textbox", { name: messages.common.reference });
      const submit = () => {
        fireEvent.change(
          screen.getByRole("textbox", {
            name: `${messages.billing.amount} (${CURRENCY})`,
          }),
          { target: { value: "1200" } },
        );
        if (calls.length > 0 && scenario === "reopen") {
          expect(screen.queryByText(remaining)).toBeNull();
        }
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
          isDisabledControl(
            screen.getByRole("button", {
              name: labels.record,
            }),
          ),
        ).toBe(false);
      });
      expect(changes).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(firstField).toHaveProperty("value", "Receipt 1");
      expect(screen.queryByText(remaining)).toBeNull();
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

// Midnight in Prague is 23:00 UTC, the device's zone in these tests.
const BEFORE_MIDNIGHT = new Date("2026-01-05T22:59:30.000Z");
const AFTER_MIDNIGHT = new Date("2026-01-05T23:00:10.000Z");
const NEXT_MORNING = new Date("2026-01-06T08:00:00.000Z");

type PaymentKind = Parameters<typeof openDialog>[0];
type Entries = { amount: string; reference: string };

const PAYMENT_LABELS = {
  payment: {
    record: messages.billing.invoices.payments.record,
    date: messages.billing.invoices.payments.paidOn,
  },
  refund: {
    record: messages.billing.refunds.record,
    date: messages.billing.refunds.date,
  },
} as const satisfies Record<PaymentKind, { record: string; date: string }>;

const sentPaymentSchema = v.object({
  amount: v.number(),
  paidOn: v.string(),
  reference: v.nullable(v.string()),
});

const paymentAcrossMidnight = (
  reply: () => Response = () => Response.json({ id: "payment-1" }),
  kind: PaymentKind = "payment",
) => {
  const sent: ({ key: string | null } & v.InferOutput<
    typeof sentPaymentSchema
  >)[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      sent.push({
        key: request.headers.get("Idempotency-Key"),
        ...v.parse(sentPaymentSchema, await request.json()),
      });
      return reply();
    },
    { preconnect: originalFetch.preconnect },
  );
  setSystemTime(BEFORE_MIDNIGHT);
  const labels = PAYMENT_LABELS[kind];
  const dateField = () =>
    screen.getByRole("button", { name: new RegExp(`^${labels.date}`, "u") });
  return {
    ...openDialog(kind, "Europe/Prague"),
    sent,
    save: async () =>
      fireEvent.click(
        await screen.findByRole("button", { name: labels.record }),
      ),
    enter: ({ amount, reference }: Entries) => {
      for (const [name, value] of [
        [`${messages.billing.amount} (${CURRENCY})`, amount],
        [messages.common.reference, reference],
      ] as const) {
        fireEvent.change(screen.getByRole("textbox", { name }), {
          target: { value },
        });
      }
    },
    shownDate: () => dateField().textContent,
    pick: async (date: string) => {
      const trigger = dateField();
      fireEvent.click(trigger);
      await waitFor(() =>
        expect(trigger.getAttribute("aria-expanded")).toBe("true"),
      );
      // The floating calendar is not laid out here, so it has no visible roles.
      const day = await waitFor(
        () =>
          document.querySelector(`button[data-date="${date}"]`) ??
          panic(`The calendar shows no ${date}`),
      );
      const disabled = isDisabledControl(day);
      fireEvent.click(day);
      return disabled ? "disabled" : "picked";
    },
  };
};
const wake = (at: Date) => {
  setSystemTime(at);
  act(() => {
    globalThis.dispatchEvent(new Event("focus"));
  });
};

test.each([
  { scenario: "reopened just after midnight", at: AFTER_MIDNIGHT },
  { scenario: "opened after a night asleep", at: NEXT_MORNING },
])("a payment $scenario starts on the new day", async ({ at }) => {
  const { changes, close, open, save, sent } = paymentAcrossMidnight();
  close();
  // No tick and no focus yet: the page still shows the day before.
  setSystemTime(at);
  open();
  await save();
  await waitFor(() => expect(changes).toEqual([false]));
  expect(sent.map(({ paidOn }) => paidOn)).toEqual(["2026-01-06"]);
});

test("an open payment follows the day until a date is picked", async () => {
  const { changes, save, sent } = paymentAcrossMidnight();
  wake(NEXT_MORNING);
  expect(screen.getByTestId("day").textContent).toBe("2026-01-06");
  await save();
  await waitFor(() => expect(changes).toEqual([false]));
  expect(sent.map(({ paidOn }) => paidOn)).toEqual(["2026-01-06"]);
});

test("refund dates run from the credit note date through the organization’s day", async () => {
  const { pick, sent, save, changes } = paymentAcrossMidnight(
    undefined,
    "refund",
  );
  wake(AFTER_MIDNIGHT);
  expect(screen.getByTestId("day").textContent).toBe("2026-01-06");
  expect(await pick("2026-01-03")).toBe("picked");
  const messagesForRefund = messages.billing.refunds;
  expect(screen.getByText(messagesForRefund.historical)).toBeTruthy();
  expect(
    screen.queryByText(
      messagesForRefund.remainingAfter.replace("{amount}", () =>
        formatCurrencyAmount(0, CURRENCY),
      ),
    ),
  ).toBeNull();
  expect(await pick("2026-01-06")).toBe("picked");
  expect(screen.queryByText(messagesForRefund.historical)).toBeNull();
  expect(await pick("2026-01-03")).toBe("picked");
  await save();
  await waitFor(() => expect(changes).toEqual([false]));
  expect(sent.map(({ paidOn }) => paidOn)).toEqual(["2026-01-03"]);
});

test.each(["2026-01-02", "2026-01-06"])(
  "a refund cannot pick an out-of-range day (%s)",
  async (date) => {
    const { pick, sent } = paymentAcrossMidnight(undefined, "refund");
    expect(await pick(date)).toBe("disabled");
    expect(sent).toHaveLength(0);
  },
);

test("a chosen date is rechecked when the organization’s day changes", async () => {
  const { pick, sent, save, changes } = paymentAcrossMidnight();
  wake(AFTER_MIDNIGHT);
  expect(await pick("2026-01-06")).toBe("picked");
  wake(BEFORE_MIDNIGHT);
  expect(screen.getByTestId("day").textContent).toBe("2026-01-05");
  await save();
  await screen.findByText(messages.billing.quickEntry.futureDate);
  expect(sent).toHaveLength(0);
  expect(await pick("2026-01-05")).toBe("picked");
  await save();
  await waitFor(() => expect(changes).toEqual([false]));
  expect(sent.map(({ paidOn }) => paidOn)).toEqual(["2026-01-05"]);
});

test("an ordinary receipt can predate issue", async () => {
  const { pick, sent, save, changes } = paymentAcrossMidnight();
  expect(await pick("2026-01-02")).toBe("picked");
  await save();
  await waitFor(() => expect(changes).toEqual([false]));
  expect(sent.map(({ paidOn }) => paidOn)).toEqual(["2026-01-02"]);
});

test("a picked payment date stays when the day changes", async () => {
  const { changes, pick, save, sent } = paymentAcrossMidnight();
  await pick("2026-01-05");
  wake(NEXT_MORNING);
  expect(screen.getByTestId("day").textContent).toBe("2026-01-06");
  await save();
  await waitFor(() => expect(changes).toEqual([false]));
  expect(sent.map(({ paidOn }) => paidOn)).toEqual(["2026-01-05"]);
});

test.each([
  { retry: "same form", reopened: false },
  { retry: "reopened form", reopened: true },
])(
  "an unconfirmed payment keeps its day and key when retried after midnight ($retry)",
  async ({ reopened }) => {
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    try {
      let lost = true;
      const { changes, reopen, save, sent } = paymentAcrossMidnight(() => {
        if (lost) {
          lost = false;
          throw new TypeError("Payment committed but response lost");
        }
        return Response.json({ id: "payment-1" });
      });
      await save();
      await waitFor(() => expect(toast).toHaveBeenCalled());
      wake(AFTER_MIDNIGHT);
      if (reopened) {
        reopen();
      }
      await save();
      await waitFor(() => expect(changes).toEqual([false]));
      expect(sent).toHaveLength(2);
      expect(sent.at(0)?.paidOn).toBe("2026-01-05");
      expect(sent.at(1)).toEqual(sent.at(0));
    } finally {
      toast.mockRestore();
    }
  },
);

const FIRST: Entries = { amount: "1200", reference: "Receipt 1" };
const SECOND: Entries = { amount: "800", reference: "Receipt 2" };
const SHOWN = {
  "2026-01-05": "5 Jan 2026",
  "2026-01-06": "6 Jan 2026",
} as const;

const ANSWERS = {
  lost: () => {
    throw new TypeError("The answer was lost");
  },
  refused: () => Response.json({ message: "Payment refused" }, { status: 409 }),
  recorded: () => Response.json({ id: "payment-1" }),
} as const satisfies Record<string, () => Response>;

/** Sends FIRST before midnight without a confirmed answer; later sends succeed. */
const unconfirmedBeforeMidnight = async ({
  kind,
  answer = "lost",
  picked,
}: {
  kind: PaymentKind;
  answer?: Exclude<keyof typeof ANSWERS, "recorded">;
  picked?: string;
}) => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  let next: keyof typeof ANSWERS = answer;
  const form = paymentAcrossMidnight(() => {
    const reply = ANSWERS[next];
    next = "recorded";
    return reply();
  }, kind);
  form.enter(FIRST);
  if (picked !== undefined) {
    await form.pick(picked);
  }
  await form.save();
  await waitFor(() => expect(toast).toHaveBeenCalled());
  wake(AFTER_MIDNIGHT);
  form.reopen();
  return form;
};

describe.each([{ kind: "payment" }, { kind: "refund" }] as const)(
  "a $kind after an unconfirmed one",
  ({ kind }) => {
    afterEach(() => {
      mock.restore();
    });

    test.each([{ picked: undefined }, { picked: "2026-01-03" }])(
      "a reduced limit admits only the exact retry after reopening ($picked)",
      async ({ picked }) => {
        const { enter, changes, save, sent, pick, refreshLimit } =
          await unconfirmedBeforeMidnight(picked ? { kind, picked } : { kind });
        refreshLimit(500);
        enter({ ...FIRST, reference: "A different entry" });
        if (picked) {
          await pick(picked);
        }
        await save();
        const limit =
          kind === "payment"
            ? messages.billing.invoices.payments.amountTooHigh
            : messages.billing.invoices.credit.amountTooHigh;
        await screen.findByText(
          limit.replace("{amount}", () => formatCurrencyAmount(500, CURRENCY)),
        );
        expect(sent).toHaveLength(1);
        enter(FIRST);
        await save();
        await waitFor(() => expect(changes).toEqual([false]));
        expect(sent.at(1)).toEqual(sent.at(0));
      },
    );

    test("has the current day when its entries differ", async () => {
      const { changes, enter, save, sent, shownDate } =
        await unconfirmedBeforeMidnight({ kind });
      enter(SECOND);
      expect(shownDate()).toContain(SHOWN["2026-01-06"]);
      await save();
      await waitFor(() => expect(changes).toEqual([false]));
      expect(sent.map(({ paidOn }) => paidOn)).toEqual([
        "2026-01-05",
        "2026-01-06",
      ]);
      expect(sent.at(1)?.key).not.toBe(sent.at(0)?.key);
    });

    test("shows the day it is sent with as the entries change", async () => {
      const { enter, shownDate } = await unconfirmedBeforeMidnight({ kind });
      expect(shownDate()).toContain(SHOWN["2026-01-06"]);
      enter(FIRST);
      expect(shownDate()).toContain(SHOWN["2026-01-05"]);
      enter(SECOND);
      expect(shownDate()).toContain(SHOWN["2026-01-06"]);
    });

    test("leaves the unconfirmed one its day and key once confirmed", async () => {
      const { changes, enter, reopen, save, sent, shownDate } =
        await unconfirmedBeforeMidnight({ kind });
      enter(SECOND);
      await save();
      await waitFor(() => expect(changes).toEqual([false]));
      reopen();
      enter(FIRST);
      expect(shownDate()).toContain(SHOWN["2026-01-05"]);
      await save();
      await waitFor(() => expect(changes).toEqual([false, false]));
      expect(sent).toHaveLength(3);
      expect(sent.at(2)).toEqual(sent.at(0));
    });

    test("does not take a date picked for the unconfirmed one", async () => {
      const { changes, enter, pick, reopen, save, sent, shownDate } =
        await unconfirmedBeforeMidnight({ kind, picked: "2026-01-03" });
      enter(FIRST);
      expect(shownDate()).toContain(SHOWN["2026-01-06"]);
      await save();
      await waitFor(() => expect(changes).toEqual([false]));
      expect(sent.at(1)?.paidOn).toBe("2026-01-06");
      expect(sent.at(1)?.key).not.toBe(sent.at(0)?.key);
      reopen();
      enter(FIRST);
      await pick("2026-01-03");
      await save();
      await waitFor(() => expect(changes).toEqual([false, false]));
      expect(sent.at(2)).toEqual(sent.at(0));
    });

    test("repeats it when the day shown is picked", async () => {
      const { changes, enter, pick, save, sent } =
        await unconfirmedBeforeMidnight({ kind });
      enter(FIRST);
      await pick("2026-01-05");
      await save();
      await waitFor(() => expect(changes).toEqual([false]));
      expect(sent.at(1)).toEqual(sent.at(0));
    });

    test("repeats a refused one with its day and key", async () => {
      const { changes, enter, save, sent, shownDate } =
        await unconfirmedBeforeMidnight({ kind, answer: "refused" });
      enter(FIRST);
      expect(shownDate()).toContain(SHOWN["2026-01-05"]);
      await save();
      await waitFor(() => expect(changes).toEqual([false]));
      expect(sent.at(1)).toEqual(sent.at(0));
    });
  },
);
test("a payment still being recorded cannot be recorded again from a reopened dialog", async () => {
  const reply = Promise.withResolvers<Response>();
  let writes = 0;
  globalThis.fetch = Object.assign(
    async () => {
      writes += 1;
      return await reply.promise;
    },
    { preconnect: originalFetch.preconnect },
  );
  const { changes, reopen } = openDialog("payment");
  const record = () =>
    screen.getByRole("button", {
      name: messages.billing.invoices.payments.record,
    });
  await screen.findByRole("textbox", { name: messages.common.reference });
  fireEvent.click(record());
  await waitFor(() => expect(writes).toBe(1));

  reopen();
  const reference = await screen.findByRole("textbox", {
    name: messages.common.reference,
  });
  expect(reference.closest("fieldset")?.disabled).toBe(true);
  fireEvent.click(record());
  const form = reference.closest("form");
  if (!form) {
    throw new TypeError("Payment form is missing");
  }
  fireEvent.submit(form);
  await act(async () => reply.resolve(Response.json({ id: "payment-1" })));

  await waitFor(() =>
    expect(reference.closest("fieldset")?.disabled).toBe(false),
  );
  expect(writes).toBe(1);
  // The reply belongs to the closed dialog, so the open one stays.
  expect(changes).toEqual([]);
});

const paymentRow = (reference: string) =>
  screen.getByText(reference).closest("li") ?? panic(`No payment ${reference}`);

type Detail = Parameters<typeof InvoicePaymentsSection>[0]["invoice"];
const deposit = {
  evidence: "recorded",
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
const paid = {
  status: "paid",
  totalAmount: cents(13_500),
  creditNotes: { type: "complete", rows: [] },
  settlement: { kind: "paid" },
  currency: "USD",
  paidAmount: cents(13_500),
  outstandingAmount: cents(0),
  documentType: "invoice",
  refundedAmount: cents(0),
  deductedBy: { type: "complete", rows: [] },
  refundLimit: null,
  payments: [deposit, settlement],
} satisfies Detail;

const renderReceipts = (invoice: Detail, canUpdate = true) => {
  const client = new QueryClient();
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <InvoicePaymentsSection
            workspaceId={WORKSPACE}
            invoiceId={INVOICE}
            invoice={invoice}
            canUpdate={canUpdate}
            onRecord={null}
          />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test("keeps a legacy settlement distinct from a recorded payment by another method", () => {
  renderReceipts({
    ...paid,
    payments: [
      { ...deposit, evidence: "settlement", method: "other", recordedBy: null },
      { ...settlement, method: "other" },
    ],
  });
  const labels = messages.billing.invoices.payments;
  const legacy = paymentRow("Deposit").textContent;
  expect(legacy).toContain(labels.legacySettlement);
  expect(legacy).toContain(labels.unverified);
  expect(legacy).not.toContain(labels.methods.other);
  expect(legacy).not.toContain(SHOWN["2026-01-05"]);
  expect(legacy).toContain(formatCurrencyAmount(deposit.amount, paid.currency));
  const recorded = paymentRow("Settlement").textContent;
  expect(recorded).toContain(labels.methods.other);
  expect(recorded).toContain(SHOWN["2026-01-06"]);
  expect(recorded).not.toContain(labels.legacySettlement);
});

test("a cached payment without evidence cannot claim a day, method or legacy origin", () => {
  const cached = { ...deposit };
  Reflect.deleteProperty(cached, "evidence");
  renderReceipts({ ...paid, payments: [cached, settlement] }, false);
  const labels = messages.billing.invoices.payments;
  const row = paymentRow("Deposit");
  expect(row.textContent).toContain(labels.unverified);
  expect(row.textContent).not.toContain(labels.legacySettlement);
  expect(row.textContent).not.toContain(labels.methods.bank_transfer);
  expect(row.textContent).not.toContain(SHOWN["2026-01-05"]);
  expect(within(row).queryByRole("button")).toBeNull();
});

const previewFor = async (invoice: Detail, reference: string) => {
  renderReceipts(invoice);
  const labels =
    invoice.documentType === "credit_note"
      ? messages.billing.refunds
      : messages.billing.invoices.payments;
  fireEvent.click(
    within(paymentRow(reference)).getByRole("button", { name: labels.void }),
  );
  return await screen.findByRole("alertdialog");
};

test("a void smaller than the excess still leaves a refund due", async () => {
  const dialog = await previewFor(
    {
      ...paid,
      totalAmount: cents(9000),
      settlement: { kind: "overpaid", refundAmount: cents(4500) },
    },
    "Deposit",
  );
  const labels = messages.billing.invoices.payments;
  const balance = labels.refundAmount.replace("{amount}", () =>
    formatCurrencyAmount(1000, paid.currency),
  );
  expect(dialog.textContent).toContain(
    labels.voidPreview.replace("{balance}", () => balance),
  );
});

test("voiding a payment larger than the excess reopens only the uncovered balance", async () => {
  const dialog = await previewFor(
    {
      ...paid,
      totalAmount: cents(9000),
      settlement: { kind: "overpaid", refundAmount: cents(4500) },
    },
    "Settlement",
  );
  const labels = messages.billing.invoices.payments;
  const balance = labels.outstandingAmount.replace("{amount}", () =>
    formatCurrencyAmount(5500, paid.currency),
  );
  expect(dialog.textContent).toContain(
    labels.voidPreview.replace("{balance}", () => balance),
  );
});

test("the balance still reflects an issued credit after voiding a payment", async () => {
  const dialog = await previewFor(
    {
      ...paid,
      creditNotes: {
        type: "complete",
        rows: [
          {
            id: toSafeId<"invoice">("credit"),
            invoiceNumber: "CN-2026-002",
            status: "sent",
            invoiceDate: "2026-01-08",
            refundedAmount: cents(0),
            final: false,
          },
        ],
      },
      settlement: { kind: "overpaid", refundAmount: cents(3500) },
    },
    "Deposit",
  );
  const labels = messages.billing.invoices.payments;
  const balance = labels.outstandingAmount.replace("{amount}", () =>
    formatCurrencyAmount(0, paid.currency),
  );
  expect(dialog.textContent).toContain(
    labels.voidPreview.replace("{balance}", () => balance),
  );
});

const expectNoVoidPreview = (dialog: HTMLElement) => {
  const labels = messages.billing.invoices.payments;
  const prefixEnd = labels.voidPreview.indexOf("{balance}");
  expect(prefixEnd).toBeGreaterThan(0);
  expect(dialog.textContent).toContain(labels.confirmVoid);
  expect(dialog.textContent).not.toContain(
    labels.voidPreview.slice(0, prefixEnd),
  );
};

test("excess inconsistent with the invoice and its credits is never quoted", async () => {
  const dialog = await previewFor(
    {
      ...paid,
      totalAmount: cents(9000),
      settlement: { kind: "overpaid", refundAmount: cents(1500) },
    },
    "Settlement",
  );
  expectNoVoidPreview(dialog);
});

test("a payment list missing part of the balance offers no projection", async () => {
  const dialog = await previewFor(
    { ...paid, payments: [settlement] },
    "Settlement",
  );
  expectNoVoidPreview(dialog);
});

test("a refund keeps the original receipts in place", () => {
  renderReceipts({ ...paid, refundedAmount: cents(1500) });
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  expect(screen.getAllByText(messages.billing.refunds.voidFirst)).toHaveLength(
    2,
  );
});

test("recorded credit note refunds retain their own reversal", () => {
  renderReceipts({ ...paid, documentType: "credit_note" });
  expect(
    screen.getAllByRole("button", { name: messages.billing.refunds.void }),
  ).toHaveLength(2);
});

const refunded = {
  ...paid,
  documentType: "credit_note",
  totalAmount: cents(-13_500),
  refundLimit: cents(0),
} satisfies Detail;

const refundPreview = (amount: number) =>
  messages.billing.refunds.voidPreview.replace("{amount}", () =>
    formatCurrencyAmount(amount, paid.currency),
  );

test("voiding one refund on a paid credit note leaves the other refund recorded", async () => {
  const dialog = await previewFor(refunded, "Settlement");
  expect(dialog.textContent).toContain(refundPreview(3500));
  expect(dialog.textContent).toContain(messages.billing.refunds.confirmVoid);
});

test("voiding the last active refund shows zero even with a smaller original refund limit", async () => {
  const dialog = await previewFor(
    {
      ...refunded,
      status: "sent",
      settlement: { kind: "open" },
      paidAmount: cents(3500),
      outstandingAmount: cents(10_000),
      refundLimit: cents(1000),
      payments: [
        deposit,
        {
          ...settlement,
          voidedAt: "2026-01-07T09:00:00.000Z",
          voidedBy: toSafeId<"user">("owner"),
        },
      ],
    },
    "Deposit",
  );
  expect(dialog.textContent).toContain(refundPreview(0));
});

for (const [scenario, changes] of [
  ["missing refund", { payments: [deposit] }],
  [
    "different credit note",
    {
      payments: [
        deposit,
        { ...settlement, invoiceId: toSafeId<"invoice">("other") },
      ],
    },
  ],
  ["inconsistent total", { totalAmount: cents(-14_000) }],
  ["positive total", { totalAmount: cents(13_500) }],
] satisfies [string, Partial<Detail>][]) {
  test(`refund reversal remains available without a projection for a ${scenario}`, async () => {
    const dialog = await previewFor({ ...refunded, ...changes }, "Deposit");
    const { voidPreview, confirmVoid } = messages.billing.refunds;
    const prefix = voidPreview.slice(0, voidPreview.indexOf("{amount}"));
    expect(prefix.length).toBeGreaterThan(0);
    expect(dialog.textContent).not.toContain(prefix);
    expect(dialog.textContent).toContain(confirmVoid);
  });
}

test("read-only access offers no reversal or instructions", () => {
  renderReceipts({ ...paid, refundedAmount: cents(1500) }, false);
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  expect(screen.queryByText(messages.billing.refunds.voidFirst)).toBeNull();
});

test("partial advance reversal can leave exactly the live deductions including drafts, excluding void invoices", () => {
  renderReceipts({
    ...paid,
    documentType: "advance",
    deductedBy: {
      type: "complete",
      rows: [
        {
          invoiceId: toSafeId<"invoice">("draft"),
          invoiceNumber: null,
          status: "draft",
          amount: cents(7000),
        },
        {
          invoiceId: toSafeId<"invoice">("issued"),
          invoiceNumber: "2026-1",
          status: "sent",
          amount: cents(3000),
        },
        {
          invoiceId: toSafeId<"invoice">("void"),
          invoiceNumber: "2026-2",
          status: "void",
          amount: cents(1),
        },
      ],
    },
  });
  expect(
    within(paymentRow("Deposit")).getByRole("button", {
      name: messages.billing.invoices.payments.void,
    }),
  ).toBeTruthy();
  const blocked = within(paymentRow("Settlement"));
  expect(blocked.queryByRole("button")).toBeNull();
  expect(
    blocked.getByText(messages.billing.invoices.deduction.advanceDeducted),
  ).toBeTruthy();
});

test("incomplete advance history defers the decision and confirms the selected one of two equal payments", async () => {
  renderReceipts({
    ...paid,
    documentType: "advance",
    paidAmount: cents(7000),
    payments: [
      deposit,
      { ...deposit, id: settlement.id, reference: "Second deposit" },
    ],
    deductedBy: { type: "overflow", cap: 20 },
  });
  fireEvent.click(
    within(paymentRow("Second deposit")).getByRole("button", {
      name: messages.billing.invoices.payments.void,
    }),
  );
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain(
    messages.billing.invoices.deduction.checkOnVoid,
  );
  expect(dialog.textContent).toContain("#2");
  expect(dialog.textContent).toContain(
    messages.billing.invoices.payments.methods.bank_transfer,
  );
  expect(within(dialog).getByText("Second deposit")).toBeTruthy();
  expect(within(dialog).queryByText("Deposit")).toBeNull();
});

const checkPaymentCorrection = async (reply: "received" | "lost") => {
  const receipt = {
    ...settlement,
    voidedAt: "2026-01-07T09:00:00.000Z",
    voidedBy: toSafeId<"user">("owner"),
  };
  const reopened = {
    status: "sent",
    creditNotes: paid.creditNotes,
    totalAmount: paid.totalAmount,
    settlement: { kind: "open" },
    currency: "USD",
    paidAmount: deposit.amount,
    outstandingAmount: settlement.amount,
    documentType: "invoice",
    refundedAmount: cents(0),
    deductedBy: { type: "complete", rows: [] },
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
    const { data } = useQuery(
      invoiceByIdOptions(ownerGrant(BILLING_MATTER_READ_PERMISSION), {
        workspaceId: WORKSPACE,
        invoiceId: INVOICE,
      }),
    );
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
    labels.paidAmount.replace("{amount}", () =>
      formatCurrencyAmount(detail.paidAmount, detail.currency),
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
    const row = paymentRow("Settlement");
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
      within(paymentRow("Settlement")).queryByRole("button", {
        name: labels.void,
      }),
    ).toBeNull();
    expect(
      within(paymentRow("Deposit")).getByRole("button", { name: labels.void }),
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
