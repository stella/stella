import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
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
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { BillingArrangementEditor } =
  await import("./billing-arrangement-editor");

const GRANT = ownerGrant(BILLING_MATTER_READ_PERMISSION);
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
          <BillingArrangementEditor grant={GRANT} workspaceId={workspaceId} />
          {peer && (
            <BillingArrangementEditor grant={GRANT} workspaceId={workspaceId} />
          )}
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

const startSave = async (respond: (method: string) => Promise<Response>) => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        return await respond(request.method);
      },
      { preconnect: () => undefined },
    ),
  );
  const client = mount(hourly);
  fireEvent.change(await screen.findByDisplayValue("EUR"), {
    target: { value: "CAD" },
  });
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  return client;
};

test.each([2, 3])(
  "a late save preserves the draft and cache after reloading revision %i",
  async (revision) => {
    const pending = Promise.withResolvers<Response>();
    const client = await startSave(async () => await pending.promise);
    await waitFor(() => expect(client.isMutating()).toBe(1));
    const saved = { ...hourly, revision: 2, currency: "CAD" };
    const latest = { arrangement: { ...saved, revision } };
    client.setQueryData(key, latest);
    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.reload }),
    );
    const fresh = await screen.findByDisplayValue("CAD");
    fireEvent.change(fresh, { target: { value: "CHF" } });
    expect(screen.getByDisplayValue("CHF")).toBe(fresh);
    pending.resolve(Response.json(saved));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(client.getQueryData(key)).toEqual(latest);
    client.setQueryData(key, {
      arrangement: { ...hourly, revision: revision + 1, currency: "GBP" },
    });
    await screen.findByRole("button", { name: messages.common.reload });
    expect(screen.queryByDisplayValue("CHF")).toBe(fresh);
    client.clear();
  },
);

test("a refused revision stays blocked until a recovery read succeeds", async () => {
  let reads = 0;
  const client = await startSave(async (method) => {
    if (method === "PUT") {
      return Response.json(
        { code: "billing_arrangement_stale", message: "Stale" },
        { status: 409 },
      );
    }
    reads++;
    return reads === 1
      ? Response.json({ message: "Unavailable" }, { status: 500 })
      : Response.json({
          arrangement: { ...hourly, revision: 2, currency: "GBP" },
        });
  });
  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(
    screen.queryByRole("button", { name: messages.common.save }),
  ).toBeNull();
  expect(screen.getByDisplayValue("CAD")).toBeTruthy();
  fireEvent.click(retry);
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.reload }),
  );
  expect(await screen.findByDisplayValue("GBP")).toBeTruthy();
  client.clear();
});
