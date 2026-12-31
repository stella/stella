import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/invoices/invoice-1",
});

const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const {
  defaultScheduler,
  notifyManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
} = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { invoicesKeys } = await import("@/lib/workspaces/queries/invoices");
const { timeEntriesKeys } =
  await import("@/lib/workspaces/queries/time-entries");
const { expensesQueryRoot } = await import("@/lib/resource-query-roots.logic");
const { InvoiceLineEditor } = await import("./invoice-line-editor");

type InvoiceLine = Parameters<typeof InvoiceLineEditor>[0]["line"];

const WORKSPACE = "matter-1";
const INVOICE = "invoice-1";
const LINE = "line-1";
const LINE_PATH = `/invoices/${WORKSPACE}/${INVOICE}/lines/${LINE}`;
// A currency without minor units: happy-dom's step check flags whole amounts
// against a 0.01 step as mismatched, which a browser accepts.
const CURRENCY = "JPY";
const INVOICE_KEY = invoicesKeys.byId(WORKSPACE, INVOICE);
const TIME_KEY = [...timeEntriesKeys.all(WORKSPACE), "list"];
// Another matter billed on the same invoice.
const OTHER_TIME_KEY = [...timeEntriesKeys.all("matter-2"), "list"];
const OTHER_EXPENSE_KEY = expensesQueryRoot("matter-2");
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  notifyManager.setScheduler(defaultScheduler);
  await act(async () => {
    cleanup();
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** A draft line billing 1.5 hours at 2,500 yen, as the invoice recorded it. */
const draftLine = (overrides: Partial<InvoiceLine> = {}): InvoiceLine =>
  ({
    workspaceId: toSafeId<"workspace">(WORKSPACE),
    id: toSafeId<"invoiceLine">(LINE),
    position: 0,
    recordedDescription: "Lease review",
    recordedQuantity: "1.5",
    recordedUnit: "h",
    recordedUnitPrice: cents(2500),
    recordedNetAmount: cents(3750),
    description: "Lease review",
    quantity: "1.5",
    unit: "h",
    unitPrice: cents(2500),
    vatRateBps: 1000,
    vatTreatment: "domestic_vat",
    exemptionReason: null,
    netAmount: cents(3750),
    vatAmount: cents(375),
    grossAmount: cents(4125),
    source: "time_entry",
    billingPurpose: "ordinary",
    timeEntryId: toSafeId<"timeEntry">("entry-1"),
    expenseId: null,
    releasedAt: null,
    creditedLineId: null,
    creditedById: null,
    unreservedLineNet: null,
    workspace: {
      id: toSafeId<"workspace">(WORKSPACE),
      name: "Lease",
      color: null,
    },
    ...overrides,
  }) satisfies InvoiceLine;

type ApiCall = {
  method: string;
  path: string;
  capability: string | null;
  body: unknown;
};

/** The line endpoints: each write answers ok unless the test refuses it. */
const serveLines = ({
  refuse = false,
  loseReply = false,
  until,
}: {
  refuse?: boolean;
  loseReply?: boolean;
  /** Holds back every answer until it settles. */
  until?: Promise<undefined>;
} = {}) => {
  const calls: ApiCall[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname.replace(/^.*\/v1/u, "");
      const text = await request.text();
      calls.push({
        method: request.method,
        path,
        capability: request.headers.get(CAPABILITY_REQUEST_HEADER),
        body: text === "" ? null : JSON.parse(text),
      });
      await until;
      if (refuse) {
        return Response.json(
          {
            code: "invoice_not_draft",
            message: "Only a draft invoice can change",
          },
          { status: 409 },
        );
      }
      if (loseReply) {
        throw new TypeError("Line response lost");
      }
      return Response.json({ id: LINE });
    },
    { preconnect: originalFetch.preconnect },
  );
  return calls;
};

const mount = (
  line: InvoiceLine,
  editable = true,
  locale = "en-GB",
  currency = CURRENCY,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  // The invoice and the time behind it, as the detail page holds them.
  client.setQueryData(INVOICE_KEY, { id: INVOICE });
  client.setQueryData(TIME_KEY, { items: [] });
  client.setQueryData(OTHER_TIME_KEY, { items: [] });
  client.setQueryData(OTHER_EXPENSE_KEY, { items: [] });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale={locale} timeZone="UTC">
          <InvoiceLineEditor
            currency={currency}
            editable={editable}
            invoiceId={INVOICE}
            line={line}
            readAt={0}
            workspaceId={WORKSPACE}
          />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
};

/** The editor of one line, and a way to show a newer version of that line. */
const mountStoredLine = (line: InvoiceLine) => {
  const client = new QueryClient();
  let reads = 0;
  const page = (shown: InvoiceLine) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <InvoiceLineEditor
            currency={CURRENCY}
            editable
            invoiceId={INVOICE}
            line={shown}
            readAt={reads}
            workspaceId={WORKSPACE}
          />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(page(line));
  return {
    show: async (newer: InvoiceLine) => {
      reads += 1;
      await act(async () => {
        rerender(page(newer));
      });
    },
  };
};

const invalidated = (
  client: InstanceType<typeof QueryClient>,
  key: readonly unknown[],
) => client.getQueryState(key)?.isInvalidated === true;

const field = (name: string) => screen.getByRole("textbox", { name });

const typeInto = async (input: HTMLElement, value: string) => {
  await act(async () => {
    fireEvent.change(input, { target: { value } });
  });
};

const click = async (name: string) => {
  const button = screen.getByRole("button", { name });
  await act(async () => {
    fireEvent.click(button);
  });
};

describe("editing a draft invoice line", () => {
  test("saving sends only what changed and refreshes the invoice and its time", async () => {
    const calls = serveLines();
    const client = mount(draftLine());
    expect(
      screen.getByRole("form", { name: "Lease review" }),
      "each line is named after what it bills",
    ).toBeDefined();
    // Nothing to save until a value changes.
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();

    await typeInto(field(messages.common.description), "Lease review, call");
    await click(messages.common.save);

    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]).toEqual({
      method: "PATCH",
      path: LINE_PATH,
      capability: "invoices.lines.update",
      body: { description: "Lease review, call" },
    });
    await waitFor(() => {
      expect(invalidated(client, INVOICE_KEY)).toBe(true);
      expect(invalidated(client, TIME_KEY)).toBe(true);
    });
  });

  test("a changed quantity and unit price go out in minor units", async () => {
    const calls = serveLines();
    mount(draftLine());

    await typeInto(
      field(messages.billing.invoices.lineOverrides.quantity),
      "2",
    );
    const rate = field(messages.billing.invoiceComposer.rate);
    await typeInto(rate, "3000");
    await click(messages.common.save);

    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]?.body).toEqual({
      quantity: "2",
      unitPriceMinor: 3000,
    });
  });

  test("the same amount written another way is not a change", async () => {
    const calls = serveLines();
    mount(draftLine());
    const quantity = field(messages.billing.invoices.lineOverrides.quantity);

    await typeInto(quantity, "1.50");
    await click(messages.common.save);

    await waitFor(() => expect(quantity).toHaveProperty("value", "1.5"));
    expect(calls).toEqual([]);
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
  });

  test("a newer line keeps the unsaved edit and shows the rest", async () => {
    const calls = serveLines();
    const { show } = mountStoredLine(draftLine());
    const description = field(messages.common.description);
    const quantity = field(messages.billing.invoices.lineOverrides.quantity);
    const rate = field(messages.billing.invoiceComposer.rate);
    await typeInto(description, "Lease review, call");

    // Twice: the first newer line must not turn the edit into a stored value.
    await show(draftLine({ description: "By a colleague", quantity: "2" }));
    await show(
      draftLine({
        description: "By a colleague again",
        quantity: "3",
        unitPrice: cents(3000),
      }),
    );

    expect(description).toHaveProperty("value", "Lease review, call");
    expect(quantity).toHaveProperty("value", "3");
    expect(rate).toHaveProperty("value", "3000");
    await click(messages.common.save);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toEqual({ description: "Lease review, call" });
  });

  test("an amount written another way does not hold back a newer one", async () => {
    const calls = serveLines();
    const { show } = mountStoredLine(draftLine());
    const quantity = field(messages.billing.invoices.lineOverrides.quantity);
    await typeInto(quantity, "1.50");
    await typeInto(field(messages.common.description), "Lease review, call");

    await show(draftLine({ quantity: "2" }));

    expect(quantity).toHaveProperty("value", "2");
    await click(messages.common.save);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toEqual({ description: "Lease review, call" });
  });

  test("a newer line replaces a field put back to its stored value", async () => {
    serveLines();
    const { show } = mountStoredLine(draftLine());
    const description = field(messages.common.description);
    await typeInto(description, "Typed by mistake");
    await typeInto(description, "Lease review");

    await show(draftLine({ description: "By a colleague" }));

    expect(description).toHaveProperty("value", "By a colleague");
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
  });

  test("a line that arrives while a save runs is not an edit afterwards", async () => {
    const answer = Promise.withResolvers<undefined>();
    const calls = serveLines({ until: answer.promise });
    const { show } = mountStoredLine(draftLine());
    const description = field(messages.common.description);
    const quantity = field(messages.billing.invoices.lineOverrides.quantity);
    await typeInto(description, "Lease review, call");
    await click(messages.common.save);
    await waitFor(() => expect(calls).toHaveLength(1));

    await show(draftLine({ quantity: "2" }));
    await act(async () => {
      answer.resolve(undefined);
      await answer.promise;
    });
    await waitFor(() => expect(description).toHaveProperty("disabled", false));
    await show(draftLine({ description: "Lease review, call", quantity: "3" }));

    expect(quantity).toHaveProperty("value", "3");
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
  });

  test("a saved amount undone before it is read back is not an edit", async () => {
    serveLines();
    const { show } = mountStoredLine(draftLine());
    const quantity = field(messages.billing.invoices.lineOverrides.quantity);
    await typeInto(quantity, "2");
    await click(messages.common.save);
    await waitFor(() => expect(quantity).toHaveProperty("disabled", false));
    expect(quantity).toHaveProperty("value", "2");

    await show(draftLine());

    expect(quantity).toHaveProperty("value", "1.5");
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
  });

  test("a line that arrives while a save is refused keeps the edit", async () => {
    const answer = Promise.withResolvers<undefined>();
    serveLines({ refuse: true, until: answer.promise });
    const toasts = spyOn(stellaToast, "add").mockReturnValue("toast");
    try {
      const { show } = mountStoredLine(draftLine());
      const description = field(messages.common.description);
      await typeInto(description, "Lease review, call");
      await click(messages.common.save);
      await show(draftLine({ description: "By a colleague", quantity: "2" }));
      await act(async () => {
        answer.resolve(undefined);
        await answer.promise;
      });
      await waitFor(() => expect(toasts).toHaveBeenCalled());

      expect(description).toHaveProperty("value", "Lease review, call");
      expect(
        field(messages.billing.invoices.lineOverrides.quantity),
      ).toHaveProperty("value", "2");
      await waitFor(() =>
        expect(description).toHaveProperty("disabled", false),
      );
    } finally {
      toasts.mockRestore();
    }
  });

  test("a Slovak redisplay preserves stored quantity and price", async () => {
    const calls = serveLines();
    mount(
      draftLine({ quantity: "0.125", unitPrice: cents(123_450) }),
      true,
      "sk-SK",
      "EUR",
    );

    expect(
      field(messages.billing.invoices.lineOverrides.quantity),
    ).toHaveProperty("value", "0,125");
    expect(field(messages.billing.invoiceComposer.rate)).toHaveProperty(
      "value",
      "1234,50",
    );

    await typeInto(field(messages.common.description), "Lease review updated");
    await click(messages.common.save);

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toEqual({ description: "Lease review updated" });
  });

  test("a refused save says so and keeps the edit", async () => {
    serveLines({ refuse: true });
    const toasts = spyOn(stellaToast, "add");
    try {
      mount(draftLine());

      await typeInto(field(messages.common.description), "Lease review, call");
      await click(messages.common.save);

      await waitFor(() => {
        expect(toasts).toHaveBeenCalled();
      });
      expect(field(messages.common.description)).toHaveProperty(
        "value",
        "Lease review, call",
      );
    } finally {
      toasts.mockRestore();
    }
  });

  test("a save whose answer is lost names the connection and keeps the edit", async () => {
    serveLines({ loseReply: true });
    const toasts = spyOn(stellaToast, "add");
    try {
      mount(draftLine());

      await typeInto(field(messages.common.description), "Lease review, call");
      await click(messages.common.save);

      await waitFor(() => {
        expect(toasts).toHaveBeenCalledTimes(1);
      });
      expect(toasts.mock.calls.at(0)?.[0]).toMatchObject({
        title: messages.common.networkError,
      });
      expect(field(messages.common.description)).toHaveProperty(
        "value",
        "Lease review, call",
      );
    } finally {
      toasts.mockRestore();
    }
  });

  test("an edited line shows what was recorded and resets to it", async () => {
    const calls = serveLines();
    const client = mount(
      draftLine({
        description: "Lease review and call",
        quantity: "2",
        unitPrice: cents(3000),
        netAmount: cents(6000),
      }),
    );

    expect(
      screen.getByText(/^Edited · recorded: Lease review, 1\.5 × /u),
    ).toBeTruthy();
    await click(messages.billing.invoices.lineOverrides.resetRecorded);

    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]).toEqual({
      method: "PATCH",
      path: LINE_PATH,
      capability: "invoices.lines.update",
      body: { resetToRecorded: true },
    });
    await waitFor(() => {
      expect(invalidated(client, INVOICE_KEY)).toBe(true);
    });
  });

  const writes = {
    save: async () => {
      await typeInto(field(messages.common.description), "Lease review, call");
      await click(messages.common.save);
    },
    reset: async () =>
      await click(messages.billing.invoices.lineOverrides.resetRecorded),
    remove: async () => {
      await click(messages.common.remove);
      await click(messages.billing.invoices.removeLine);
    },
  };

  test.each([
    { name: "save", write: writes.save },
    { name: "reset", write: writes.reset },
    { name: "remove", write: writes.remove },
  ])(
    "a $name whose reply is lost refreshes every matter on the invoice without a retry",
    async ({ write }) => {
      const calls = serveLines({ loseReply: true });
      const client = mount(draftLine({ description: "Lease review and call" }));

      await write();

      await waitFor(() => {
        for (const key of [
          INVOICE_KEY,
          TIME_KEY,
          OTHER_TIME_KEY,
          OTHER_EXPENSE_KEY,
        ]) {
          expect(invalidated(client, key)).toBe(true);
        }
      });
      expect(calls).toHaveLength(1);
    },
  );

  // The write settles before or after the page renders what it read back.
  const SCHEDULERS = [
    { rendered: "at once", schedule: queueMicrotask },
    { rendered: "later", schedule: defaultScheduler },
  ] as const;
  const WRITES = [
    { write: "save", loseReply: false },
    { write: "save", loseReply: true },
    { write: "reset", loseReply: false },
    { write: "reset", loseReply: true },
  ] as const;

  test.each(
    WRITES.flatMap((write) =>
      SCHEDULERS.map((scheduler) => ({ ...write, ...scheduler })),
    ),
  )(
    "a $write keeps the line locked until the invoice is read back once, reply lost $loseReply, rendered $rendered",
    async ({ write, loseReply, schedule }) => {
      serveLines({ loseReply });
      notifyManager.setScheduler(schedule);
      const toasts = spyOn(stellaToast, "add");
      const stored = draftLine({ description: "Lease review and call" });
      const saved = draftLine({ description: "Stored by the server" });
      const readback = Promise.withResolvers<InvoiceLine>();
      let reads = 0;
      const InvoicePage = () => {
        const { data, dataUpdatedAt } = useQuery({
          queryKey: INVOICE_KEY,
          queryFn: async () => {
            reads += 1;
            return await readback.promise;
          },
          initialData: stored,
          staleTime: Infinity,
        });
        return (
          <InvoiceLineEditor
            currency={CURRENCY}
            editable
            invoiceId={INVOICE}
            line={data}
            readAt={dataUpdatedAt}
            workspaceId={WORKSPACE}
          />
        );
      };
      try {
        render(
          <QueryClientProvider client={new QueryClient()}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              <FormattingProvider locale="en-GB" timeZone="UTC">
                <InvoicePage />
              </FormattingProvider>
            </IntlProvider>
          </QueryClientProvider>,
        );

        if (write === "reset") {
          // An unsaved edit offers Save beside the reset; both must wait.
          await typeInto(
            field(messages.billing.invoices.lineOverrides.quantity),
            "2",
          );
        }
        await writes[write]();
        await waitFor(() => expect(reads).toBe(1));
        expect(
          screen.getByRole("button", { name: messages.common.save }),
        ).toBeTruthy();
        // Render every settled state: only the readback is outstanding.
        await act(async () => {
          await nextMacrotask();
        });
        expect(field(messages.common.description)).toHaveProperty(
          "disabled",
          true,
        );
        for (const button of screen.getAllByRole("button")) {
          expect(isDisabledControl(button)).toBe(true);
        }

        await act(async () => {
          readback.resolve(saved);
          await readback.promise;
        });
        // A reply that was lost may be a write that never happened: what was
        // typed stays, while an unedited field shows what is stored.
        await waitFor(() => {
          const description = field(messages.common.description);
          expect(description).toHaveProperty(
            "value",
            write === "save" && loseReply
              ? "Lease review, call"
              : "Stored by the server",
          );
          expect(description).toHaveProperty("disabled", false);
          expect(
            field(messages.billing.invoices.lineOverrides.quantity),
          ).toHaveProperty(
            "value",
            write === "reset" && loseReply ? "2" : "1.5",
          );
          expect(
            screen.queryByRole("button", { name: messages.common.save }) !==
              null,
          ).toBe(loseReply);
        });
        expect(reads).toBe(1);
        expect(toasts).toHaveBeenCalledTimes(loseReply ? 1 : 0);
      } finally {
        toasts.mockRestore();
      }
    },
  );

  test("a refused removal leaves the cached invoice as it was", async () => {
    serveLines({ refuse: true });
    const toasts = spyOn(stellaToast, "add");
    try {
      const client = mount(draftLine());

      await click(messages.common.remove);
      await click(messages.billing.invoices.removeLine);

      const dialog = within(await screen.findByRole("alertdialog"));
      expect((await dialog.findByRole("alert")).textContent).toBe(
        messages.errors.actionFailed,
      );
      expect(toasts).not.toHaveBeenCalled();
      for (const key of [
        INVOICE_KEY,
        TIME_KEY,
        OTHER_TIME_KEY,
        OTHER_EXPENSE_KEY,
      ]) {
        expect(invalidated(client, key)).toBe(false);
      }
    } finally {
      toasts.mockRestore();
    }
  });

  test("a line as recorded offers no reset", () => {
    serveLines();
    mount(draftLine());

    expect(
      screen.queryByRole("button", {
        name: messages.billing.invoices.lineOverrides.resetRecorded,
      }),
    ).toBeNull();
    expect(screen.queryByText(/^Edited · recorded/u)).toBeNull();
  });

  test("removing a line deletes it from the draft and refreshes its time", async () => {
    const calls = serveLines();
    const client = mount(draftLine());

    await click(messages.common.remove);
    await screen.findByRole("alertdialog", {
      name: 'Remove "Lease review" from the invoice?',
    });
    await click(messages.common.cancel);
    expect(calls).toHaveLength(0);

    await click(messages.common.remove);
    await click(messages.billing.invoices.removeLine);

    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]).toEqual({
      method: "DELETE",
      path: LINE_PATH,
      capability: "invoices.lines.delete",
      body: {},
    });
    await waitFor(() => {
      expect(invalidated(client, TIME_KEY)).toBe(true);
    });
  });

  test("the flat fee keeps its amount and cannot be removed", () => {
    serveLines();
    mount(draftLine({ billingPurpose: "flat_fee", source: "manual" }));

    expect(
      screen.queryByRole("button", { name: messages.common.remove }),
    ).toBeNull();
    expect(
      field(messages.billing.invoices.lineOverrides.quantity),
    ).toHaveProperty("readOnly", true);
    expect(field(messages.billing.invoiceComposer.rate)).toHaveProperty(
      "readOnly",
      true,
    );
  });

  test("an issued invoice's line is read-only", () => {
    serveLines();
    mount(draftLine(), false);

    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(within(document.body).getByText("Lease review")).toBeTruthy();
  });

  test.each([
    { unit: "h", shown: "0.0041 hr" },
    { unit: "pcs", shown: "0.0041 pcs" },
  ])(
    "a small quantity of $unit is never shown as nothing",
    ({ unit, shown }) => {
      mount(draftLine({ quantity: "0.0041", unit }), false);

      expect(document.body.textContent).toContain(shown);
    },
  );
});
