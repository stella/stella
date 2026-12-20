import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { ratesQueryRoot } from "@/lib/resource-query-roots.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/billing" });

Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { BillingArrangementEditor } =
  await import("./billing-arrangement-editor");

const workspaceId = "0194b6ec-9fff-7192-8d35-d7071cc24883";
const key = [...ratesQueryRoot(workspaceId), "arrangement"];
const hourly = { mode: "hourly", currency: "EUR", revision: 1 };

afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const mount = (initial: typeof hourly | null, peer = false) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(key, { arrangement: initial });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <BillingArrangementEditor workspaceId={workspaceId} />
          {peer && <BillingArrangementEditor workspaceId={workspaceId} />}
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  for (const trigger of screen.getAllByText(
    messages.billing.arrangement.title,
  )) {
    fireEvent.click(trigger);
  }
  return client;
};

test.each([
  {
    name: "hourly revision",
    initial: hourly,
    next: { ...hourly, revision: 2, currency: "GBP" },
  },
  { name: "first configuration", initial: null, next: hourly },
  {
    name: "flat fee",
    initial: hourly,
    next: {
      mode: "flat_fee",
      currency: "EUR",
      flatFeeAmount: 10_000,
      revision: 2,
    },
  },
])(
  "preserves the draft when a refresh supplies a new $name",
  async ({ initial, next }) => {
    const client = mount(initial, true);
    const currency =
      (await screen.findAllByDisplayValue(initial?.currency ?? "USD")).at(0) ??
      panic("Missing arrangement currency input");
    fireEvent.change(currency, { target: { value: "CAD" } });
    expect(screen.getByDisplayValue("CAD")).toBe(currency);
    await act(async () => {
      client.setQueryData(key, { arrangement: next });
    });
    // Wait for the clean editor to consume the same broadcast before checking the draft.
    await waitFor(() => {
      const updated =
        next.mode === "flat_fee"
          ? screen.queryAllByText(messages.billing.arrangement.flatFee)
          : screen.queryAllByDisplayValue(next.currency);
      expect(updated.length).toBeGreaterThan(0);
    });
    expect(screen.queryByDisplayValue("CAD")).toBe(currency);
    expect(
      screen.queryAllByRole("button", { name: messages.common.save }),
    ).toHaveLength(next.mode === "flat_fee" ? 0 : 1);
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.reload }),
    );
    expect(screen.queryByDisplayValue("CAD")).toBeNull();
    expect(
      next.mode === "flat_fee"
        ? screen.getAllByText(messages.billing.arrangement.flatFee)
        : screen.getAllByDisplayValue(next.currency),
    ).toHaveLength(2);
    client.clear();
  },
);

test.each([null, hourly])(
  "a save carries the revision originally displayed, including absence %j",
  async (initial) => {
    const submitted: unknown[] = [];
    const revision = initial?.revision ?? 0;
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const path = new URL(request.url).pathname;
          if (path.startsWith("/api/auth/")) {
            return Response.json(null);
          }
          submitted.push({
            method: request.method,
            path,
            body: await request.json(),
          });
          return Response.json({
            mode: "hourly",
            currency: "CAD",
            revision: revision + 1,
          });
        },
        { preconnect: () => undefined },
      ),
    );
    const client = mount(initial);
    fireEvent.change(
      await screen.findByDisplayValue(initial?.currency ?? "USD"),
      { target: { value: "CAD" } },
    );
    fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
    await waitFor(() =>
      expect(client.getQueryData(key)).toEqual({
        arrangement: {
          mode: "hourly",
          currency: "CAD",
          revision: revision + 1,
        },
      }),
    );
    expect(submitted).toEqual([
      {
        method: "PUT",
        path: `/v1/rates/${workspaceId}/arrangement`,
        body: { mode: "hourly", currency: "CAD", revision },
      },
    ]);
    client.clear();
  },
);
