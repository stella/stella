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

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import slovakMessages from "@/i18n/langs/sk.json";

GlobalRegistrator.register({ url: "http://localhost:3000/billing" });

Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { entitySummariesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { ExpenseForm } = await import("./expense-form");

const { useCreateExpense } =
  await import("@/lib/workspaces/mutations/expenses");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { expensesOptions } = await import("@/lib/workspaces/queries/expenses");
const WORKSPACE_ID = "0199a3c4-5b6d-7e8f-9a0b-000000009098";
const SUBMIT_LABEL = "Record expense";

afterEach(async () => {
  mock.restore();
  setSystemTime();
  await act(async () => {
    cleanup();
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const mount = (
  {
    locale = "en",
    language = "en",
    localeMessages = messages,
    timezoneId = "UTC",
  } = {},
  completion = Promise.resolve(),
) => {
  const submitted: unknown[] = [];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(entitySummariesOptions(WORKSPACE_ID).queryKey, [
    { id: "matter-1", name: "Matter one" },
  ]);
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={language} messages={localeMessages} timeZone="UTC">
        <FormattingProvider locale={locale} timeZone="UTC">
          <ExpenseForm
            defaultValues={{
              matterId: "matter-1",
              money: { amount: 1000, currency: "EUR" },
            }}
            onSubmit={async (values) => {
              submitted.push(values);
              await completion;
            }}
            submitLabel={SUBMIT_LABEL}
            timezoneId={timezoneId}
            workspaceId={WORKSPACE_ID}
          />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { client, submitted };
};

const submit = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: SUBMIT_LABEL }));
  });
};

describe("ExpenseForm currency", () => {
  test("shows the currency error beside the field and does not submit", async () => {
    const { client, submitted } = mount();
    fireEvent.change(screen.getByDisplayValue("EUR"), {
      target: { value: "12" },
    });
    await submit();

    const error = await screen.findByText(
      messages.billing.sellerProfiles.invalidCurrency,
    );
    expect(error.closest("[data-slot='field']")).not.toBeNull();
    expect(
      error
        .closest("[data-slot='field']")
        ?.querySelector("input[maxlength='3']"),
    ).not.toBeNull();
    expect(submitted).toEqual([]);
    client.clear();
  });

  test("submits a valid three-letter code", async () => {
    const { client, submitted } = mount();
    await submit();

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted.at(0)).toMatchObject({
      money: { amount: 1000, currency: "EUR" },
    });
    expect(
      screen.queryByText(messages.billing.sellerProfiles.invalidCurrency),
    ).toBeNull();
    client.clear();
  });
});

describe("ExpenseForm locale amount", () => {
  test("accepts Slovak decimals and reports ambiguous input", async () => {
    const { client, submitted } = mount({
      locale: "sk-SK",
      language: "sk",
      localeMessages: slovakMessages,
    });
    const amount = screen.getByLabelText(slovakMessages.billing.amount);
    fireEvent.change(amount, { target: { value: "1234,56" } });
    await submit();
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted.at(0)).toMatchObject({ money: { amount: 123_456 } });

    fireEvent.change(amount, { target: { value: "1.234" } });
    await submit();
    expect(
      await screen.findByText(slovakMessages.billing.invalidNumberFormat),
    ).not.toBeNull();
    expect(submitted).toHaveLength(1);
    client.clear();
  });
});

test("every expense field answers to its visible label", () => {
  const { client } = mount();
  for (const [role, name] of [
    ["button", messages.billing.expenses.dateIncurred],
    ["textbox", messages.billing.expenses.dateIncurred],
    ["combobox", messages.common.category],
    ["textbox", messages.common.description],
    ["checkbox", messages.billing.billable],
    ["spinbutton", messages.billing.expenses.markup],
  ] as const) {
    const field = screen.getByRole(role, {
      name: (accessibleName) => accessibleName.startsWith(name),
    });
    expect(field).toBeTruthy();
  }
  client.clear();
});

test("an expense blocks repeat submission while pending and permits correction afterwards", async () => {
  const request = Promise.withResolvers<undefined>();
  const { client, submitted } = mount({}, request.promise);
  const amount = screen.getByLabelText(messages.billing.amount);
  const form = amount.closest("form") ?? panic("Missing expense form");
  fireEvent.change(amount, { target: { value: "41.20" } });
  await submit();
  await waitFor(() => expect(submitted).toHaveLength(1));
  try {
    expect(amount.closest("fieldset[disabled][inert]") !== null).toBe(true);
    fireEvent.submit(form);
    await submit();
    expect(submitted).toHaveLength(1);
    expect(submitted.at(0)).toMatchObject({ money: { amount: 4120 } });
  } finally {
    await act(async () => request.resolve(undefined));
  }
  await waitFor(() => expect(form.getAttribute("aria-busy")).toBe("false"));
  expect(amount).toHaveProperty("value", "41.20");
  fireEvent.change(amount, { target: { value: "42.30" } });
  await submit();
  await waitFor(() => expect(submitted).toHaveLength(2));
  expect(submitted.at(1)).toMatchObject({ money: { amount: 4230 } });
  client.clear();
});

test("creating an expense refreshes an observed filtered list without a live event", async () => {
  const matterId = "0199a3c4-5b6d-7e8f-9a0b-000000009099";
  const list = expensesOptions(ownerGrant(BILLING_MATTER_READ_PERMISSION), {
    workspaceId: WORKSPACE_ID,
    filters: { matterId },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(list.queryKey, []);
  const methods: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        if (!url.pathname.endsWith(`/expenses/${WORKSPACE_ID}`)) {
          return panic("Unexpected expense route");
        }
        methods.push(request.method);
        if (request.method === "PUT") {
          expect(await request.json()).toMatchObject({
            matterId,
            amount: 4120,
          });
          expect(request.headers.get("idempotency-key")).toBeTruthy();
          return Response.json({ id: "created" });
        }
        expect(url.searchParams.get("matterId")).toBe(matterId);
        return Response.json({
          items: [{ id: "created", description: "Courier receipt" }],
          nextCursor: null,
        });
      },
      { preconnect: () => undefined },
    ),
  );
  const Reader = () => {
    const create = useCreateExpense();
    const { data } = useQuery(list);
    return (
      <>
        <button
          type="button"
          onClick={() =>
            create.mutate({
              workspaceId: WORKSPACE_ID,
              matterId,
              money: { amount: 4120, currency: "EUR" },
              description: "Courier",
              category: "other",
              dateIncurred: "2026-03-04",
              timezoneId: "UTC",
            })
          }
        >
          {SUBMIT_LABEL}
        </button>
        {data?.map((row) => (
          <span key={row.id}>{row.description}</span>
        ))}
      </>
    );
  };
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Reader />
      </IntlProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText(SUBMIT_LABEL));
  expect(await screen.findByText("Courier receipt")).toBeTruthy();
  expect(methods).toEqual(["PUT", "GET"]);
  client.clear();
});

test("a refused expense says why once", async () => {
  const client = new QueryClient();
  const refused: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        refused.push(request.method);
        return Response.json(
          { code: "time_period_locked", message: "Period locked" },
          { status: 409 },
        );
      },
      { preconnect: () => undefined },
    ),
  );
  const toasts = spyOn(stellaToast, "add");
  const Writer = () => {
    const create = useCreateExpense();
    return (
      <button
        disabled={create.isPending}
        onClick={() =>
          create.mutate({
            workspaceId: WORKSPACE_ID,
            matterId: "0199a3c4-5b6d-7e8f-9a0b-000000009099",
            money: { amount: 4120, currency: "EUR" },
            description: "Courier",
            category: "other",
            dateIncurred: "2026-03-04",
            timezoneId: "UTC",
          })
        }
        type="button"
      >
        {create.isError ? "Refused" : SUBMIT_LABEL}
      </button>
    );
  };
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Writer />
      </IntlProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText(SUBMIT_LABEL));
  expect(await screen.findByText("Refused")).toBeTruthy();
  expect(refused).toEqual(["PUT"]);
  expect(toasts.mock.calls).toMatchObject([
    [{ title: messages.billing.quickEntry.periodLocked }],
  ]);
  client.clear();
});

test.each([
  { timezoneId: "Pacific/Pago_Pago", today: "2026-01-05" },
  { timezoneId: "Pacific/Kiritimati", today: "2026-01-07" },
])(
  "an expense and its calendar start on today in $timezoneId",
  async ({ timezoneId, today }) => {
    setSystemTime(new Date("2026-01-06T10:30:00.000Z"));
    const { client, submitted } = mount({ timezoneId });
    fireEvent.click(
      screen.getByRole("button", {
        name: (name) => name.startsWith(messages.billing.expenses.dateIncurred),
      }),
    );
    // The floating calendar is not laid out here, so it has no visible roles.
    await waitFor(() =>
      expect(
        document.querySelector(
          `button[data-date="${today}"][aria-current="date"]`,
        ) === null,
      ).toBe(false),
    );
    await submit();
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted.at(0)).toMatchObject({ dateIncurred: today });
    client.clear();
  },
);

test("a work item this person cannot open is said before their own choice replaces it", async () => {
  const submitted: unknown[] = [];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(entitySummariesOptions(WORKSPACE_ID).queryKey, [
    { id: "matter-1", name: "Matter one" },
  ]);
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <ExpenseForm
            contextState="unavailable"
            defaultValues={{
              matterId: "",
              money: { amount: 1000, currency: "EUR" },
            }}
            editedValues={{ matterId: "matter-1" }}
            onSubmit={async (values) => {
              submitted.push(values);
            }}
            storedValues={{ matterId: "" }}
            submitLabel={SUBMIT_LABEL}
            timezoneId="UTC"
            workspaceId={WORKSPACE_ID}
          />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const useStored = await screen.findByRole("button", {
    name: messages.billing.quickEntry.useStored,
    description: "Changed meanwhile to: an item you cannot open",
  });
  expect(screen.getByDisplayValue("Matter one")).toBeTruthy();
  await act(async () => {
    fireEvent.click(useStored);
  });
  await submit();
  await waitFor(() => expect(submitted).toHaveLength(1));
  // Empty is what the form opened with, so an edit does not send it.
  expect(submitted.at(0)).toMatchObject({ matterId: "" });
  client.clear();
});

test("an invalid expense date keeps the text and blocks the old date until corrected", async () => {
  const { client, submitted } = mount();
  const field = screen.getByRole("textbox", {
    name: messages.billing.expenses.dateIncurred,
  });
  fireEvent.change(field, { target: { value: "2/31/2026" } });
  fireEvent.blur(field);
  expect(field).toHaveProperty("value", "2/31/2026");
  expect(screen.getByRole("alert").textContent).toBe(
    "February has 28 days in 2026.",
  );
  await submit();
  expect(submitted).toEqual([]);
  fireEvent.change(field, { target: { value: "2/28/2026" } });
  fireEvent.blur(field);
  expect(field).toHaveProperty("value", "February 28, 2026");
  await submit();
  await waitFor(() => expect(submitted).toHaveLength(1));
  expect(submitted[0]).toMatchObject({ dateIncurred: "2026-02-28" });
  client.clear();
});
