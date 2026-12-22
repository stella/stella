import { type ReactNode, Suspense } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

// A matter's code and rate dialogs hold no event stream here, so what they
// show after a save comes from the save itself.

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-queries");
const { billingCodesOptions } =
  await import("@/lib/workspaces/queries/billing-codes");
const { rateTablesOptions, resolvedRateOptions } =
  await import("@/lib/workspaces/queries/rates");
const { BillingCodesDialog } =
  await import("@/components/billing/billing-codes-dialog");
const { RateManagementDialog } =
  await import("@/components/billing/rate-management-dialog");

const WORKSPACE = "00000000-0000-7000-8000-00000000f002";
const OTHER_WORKSPACE = "00000000-0000-7000-8000-00000000f003";
const ORGANIZATION = "00000000-0000-7000-8000-00000000f001";
const USER = "00000000-0000-7000-8000-0000000000ff";
const OWNER = { scope: "matter", workspaceId: WORKSPACE } as const;
const OTHER_OWNER = { scope: "matter", workspaceId: OTHER_WORKSPACE } as const;

type Outcome = "saved" | "lost" | "refused";
const outcomes: { outcome: Outcome }[] = [
  { outcome: "saved" },
  { outcome: "lost" },
  { outcome: "refused" },
];

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

type ServeOptions = {
  /** The list's path, answered with `items` as they stand. */
  path: string;
  items: { before: unknown[]; after: unknown[] };
  outcome: Outcome;
};

/** One list whose write changes it, unless the API refuses the write. */
const serve = ({ path, items, outcome }: ServeOptions) => {
  const calls: string[] = [];
  let written = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith("/v1/")) {
        return Response.json(null);
      }
      calls.push(`${request.method} ${pathname}`);
      if (request.method === "GET") {
        return pathname === path
          ? Response.json({ items: written ? items.after : items.before })
          : Response.json({ items: [], arrangement: null });
      }
      if (outcome === "refused") {
        return Response.json({ message: "Refused" }, { status: 409 });
      }
      written = true;
      if (outcome === "lost") {
        throw new TypeError("Response lost");
      }
      return Response.json({});
    },
    { preconnect: () => undefined },
  );
  return {
    calls,
    reads: () => calls.filter((call) => call === `GET ${path}`).length,
    writes: () => calls.filter((call) => !call.startsWith("GET ")),
  };
};

const mount = (children: ReactNode) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: USER },
    session: {
      ...MEMBER_SESSION.session,
      userId: USER,
      activeOrganizationId: ORGANIZATION,
    },
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: ORGANIZATION,
              email: "owner@example.test",
              id: USER,
              image: null,
              name: "Owner",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <Suspense fallback={null}>{children}</Suspense>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
};

const settled = async (client: InstanceType<typeof QueryClient>) =>
  await waitFor(() => {
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  });

test.each(outcomes)(
  "deleting a matter's billing code updates its list ($outcome)",
  async ({ outcome }) => {
    const code = {
      id: "00000000-0000-7000-8000-00000000c001",
      scope: "matter",
      type: "task",
      code: "L120",
      label: "Analysis",
      active: true,
      sortOrder: 0,
    };
    const server = serve({
      path: `/v1/billing-codes/${WORKSPACE}`,
      items: { before: [code], after: [] },
      outcome,
    });
    const client = mount(
      <BillingCodesDialog onOpenChange={() => undefined} open owner={OWNER} />,
    );
    const otherCodes = billingCodesOptions(OTHER_OWNER, "task").queryKey;
    const rates = rateTablesOptions(OWNER).queryKey;
    client.setQueryData(otherCodes, []);
    client.setQueryData(rates, []);
    await screen.findByText("Analysis");
    expect(server.reads()).toBe(1);

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: messages.common.delete }),
      );
    });
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    await settled(client);

    // A refusal leaves the list as it was; a lost reply is checked.
    expect(screen.queryByText("Analysis") === null).toBe(outcome !== "refused");
    expect(server.reads()).toBe(outcome === "refused" ? 1 : 2);
    expect(client.getQueryState(otherCodes)?.isInvalidated).toBe(false);
    expect(client.getQueryState(rates)?.isInvalidated).toBe(false);
  },
);

test.each(outcomes)(
  "a new default rate table updates the list and the matter's resolved rates ($outcome)",
  async ({ outcome }) => {
    const table = {
      id: "00000000-0000-7000-8000-00000000f006",
      name: "Standard",
      currency: "EUR",
      isDefault: false,
      entryCount: 1,
    };
    const fallback = { ...table, id: `${table.id.slice(0, -1)}7`, name: "Old" };
    const server = serve({
      path: `/v1/rates/${WORKSPACE}`,
      items: {
        before: [table, { ...fallback, isDefault: true }],
        after: [
          { ...table, isDefault: true },
          { ...fallback, isDefault: true },
        ],
      },
      outcome,
    });
    const client = mount(
      <RateManagementDialog
        onOpenChange={() => undefined}
        open
        owner={OWNER}
      />,
    );
    const resolved = (workspaceId: string) =>
      resolvedRateOptions({
        workspaceId,
        userId: USER,
        date: "2026-10-01",
        activityCode: "",
      });
    const matterRate = resolved(WORKSPACE);
    const otherRate = resolved(OTHER_WORKSPACE);
    const codes = billingCodesOptions(OWNER, "task").queryKey;
    for (const { queryKey, meta } of [matterRate, otherRate]) {
      client.getQueryCache().build(client, { queryKey, meta });
      client.setQueryData(queryKey, {
        hourlyRate: 10_000,
        currency: "EUR",
        source: "matter",
      });
    }
    client.setQueryData(codes, []);

    const setDefault = { name: messages.billing.rates.setAsDefault };
    const star = await screen.findByRole("button", setDefault);
    await act(async () => {
      fireEvent.click(star);
    });
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    await settled(client);

    expect(screen.queryByRole("button", setDefault) === null).toBe(
      outcome !== "refused",
    );
    expect(server.reads()).toBe(outcome === "refused" ? 1 : 2);
    expect(client.getQueryState(matterRate.queryKey)?.isInvalidated).toBe(
      outcome !== "refused",
    );
    expect(client.getQueryState(otherRate.queryKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(codes)?.isInvalidated).toBe(false);
  },
);

test("quick changes to a billing code reach the server in order", async () => {
  const code = {
    id: "00000000-0000-7000-8000-00000000c001",
    scope: "matter",
    type: "task",
    code: "L120",
    label: "Analysis",
    active: true,
    sortOrder: 0,
  };
  const first = Promise.withResolvers<undefined>();
  const writes: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") {
        return Response.json({ items: [code] });
      }
      writes.push(request.method);
      await first.promise;
      return Response.json({});
    },
    { preconnect: () => undefined },
  );
  const client = mount(
    <BillingCodesDialog onOpenChange={() => undefined} open owner={OWNER} />,
  );
  await screen.findByText("Analysis");
  await act(async () => {
    fireEvent.click(
      screen.getByRole("checkbox", { name: messages.common.active }),
    );
  });
  await waitFor(() => expect(writes).toEqual(["PATCH"]));
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.delete }),
    );
  });
  expect(client.isMutating()).toBeGreaterThan(1);
  expect(writes).toEqual(["PATCH"]);
  first.resolve(undefined);
  await settled(client);
  expect(writes.at(-1)).toBe("DELETE");
  expect(writes.filter((method) => method === "DELETE")).toHaveLength(1);
});
