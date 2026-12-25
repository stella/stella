import { type ReactNode, Suspense, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  BILLING_MATTER_READ_PERMISSION,
  RATE_CARD_READ_PERMISSION,
} from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

// A matter's code and rate dialogs hold no event stream here, so what they
// show after a save comes from the save itself.

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { billingCodesOptions } =
  await import("@/lib/workspaces/queries/billing-codes");
const { rateTablesOptions, resolvedRateOptions } =
  await import("@/lib/workspaces/queries/rates");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { activeMemberOptions, roleOptions } = await import("@/lib/auth-queries");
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

type Outcome = "saved" | "lost" | "missing" | "refused" | "unavailable";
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
      if (outcome === "missing") {
        written = true;
        return Response.json(
          { code: "billing_code_not_found", message: "Billing code not found" },
          { status: 404 },
        );
      }
      if (outcome === "unavailable") {
        // Billing is switched off for this person; the item still exists.
        return Response.json({ message: "Not found" }, { status: 404 });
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

const mount = (children: ReactNode, role: "owner" | "member" = "owner") => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: ORGANIZATION,
      userId: USER,
    }),
    { timeZone: "UTC" },
  );
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: USER },
    session: {
      ...MEMBER_SESSION.session,
      userId: USER,
      activeOrganizationId: ORGANIZATION,
    },
  });
  client.setQueryData(roleOptions.queryKey, role);
  // Billing access lets a member read a matter's money, not the rate cards.
  client.setQueryData(activeMemberOptions.queryKey, {
    id: "member",
    userId: USER,
    organizationId: ORGANIZATION,
    role,
    billingAccess: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    user: {
      id: USER,
      name: "Ada Example",
      email: "ada@example.test",
      image: undefined,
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

const openConfirmation = async (trigger: string, itemName: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: trigger }));
  });
  await screen.findByRole("alertdialog", { name: `Delete "${itemName}"?` });
};

const answerConfirmation = async (answer: string) =>
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: answer,
      }),
    );
  });

const settled = async (client: InstanceType<typeof QueryClient>) =>
  await waitFor(() => {
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  });

test.each([
  ...outcomes,
  { outcome: "missing" as const },
  { outcome: "unavailable" as const },
])(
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
    const rates = rateTablesOptions(ownerGrant(RATE_CARD_READ_PERMISSION), {
      owner: OWNER,
    }).queryKey;
    client.setQueryData(otherCodes, []);
    client.setQueryData(rates, []);
    await screen.findByText("Analysis");
    expect(server.reads()).toBe(1);

    const deleteCode = messages.billing.codes.deleteCode;
    await openConfirmation(deleteCode, "L120 Analysis");
    expect(server.writes()).toHaveLength(0);
    await answerConfirmation(deleteCode);
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    await settled(client);

    // A refusal leaves the list as it was; a lost reply is checked.
    const refused = outcome === "refused" || outcome === "unavailable";
    expect(screen.queryByText("Analysis") === null).toBe(!refused);
    expect(server.reads()).toBe(refused ? 1 : 2);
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
          { ...fallback, isDefault: false },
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
      resolvedRateOptions(ownerGrant(BILLING_MATTER_READ_PERMISSION), {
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

    // Exactly one table is not the default: the old one, unless refused.
    const offered = screen.getByRole("button", setDefault);
    const chosen = screen.getByRole("button", { name: /Standard/u });
    expect(chosen.parentElement?.contains(offered)).toBe(outcome === "refused");
    expect(server.reads()).toBe(outcome === "refused" ? 1 : 2);
    expect(client.getQueryState(matterRate.queryKey)?.isInvalidated).toBe(
      outcome !== "refused",
    );
    expect(client.getQueryState(otherRate.queryKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(codes)?.isInvalidated).toBe(false);
  },
);

/** Holds every write until the test answers it; reads answer `body`. */
const serveHeld = (body: () => unknown) => {
  const writes: { call: string; body: unknown; answer: () => void }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") {
        return Response.json(body());
      }
      const held = Promise.withResolvers<undefined>();
      writes.push({
        call: `${request.method} ${new URL(request.url).pathname}`,
        body: await request.json(),
        answer: () => held.resolve(undefined),
      });
      await held.promise;
      return Response.json({});
    },
    { preconnect: () => undefined },
  );
  return writes;
};

const codeOwners = [
  { owner: OWNER, path: `/v1/billing-codes/${WORKSPACE}` },
  {
    owner: { scope: "organization", organizationId: ORGANIZATION } as const,
    path: "/v1/firm-billing-codes",
  },
];

/** The input the styled checkbox drives, which the browser toggles. */
const checkboxInputs = () => [
  ...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
];

test.each(codeOwners)(
  "a code shows what was last chosen and holds back no other code ($path)",
  async ({ owner, path }) => {
    const codes = [
      { id: "00000000-0000-7000-8000-00000000c001", label: "Analysis" },
      { id: "00000000-0000-7000-8000-00000000c002", label: "Drafting" },
    ].map((code, index) => ({
      ...code,
      scope: owner.scope,
      type: "task",
      code: `L12${index}`,
      active: true,
      sortOrder: index,
    }));
    const writes = serveHeld(() => ({ items: codes }));
    const client = mount(
      <BillingCodesDialog onOpenChange={() => undefined} open owner={owner} />,
    );
    await screen.findByText("Analysis");
    const press = async (index: number) =>
      await act(async () => {
        const input = checkboxInputs()[index];
        if (input === undefined) {
          throw new TypeError(`No checkbox ${index}`);
        }
        fireEvent.click(input);
      });
    const shown = () =>
      screen
        .getAllByRole("checkbox", { name: messages.common.active })
        .map((box) => box.getAttribute("aria-checked"));
    const [first, second] = codes;

    await press(0);
    await waitFor(() => expect(shown()).toEqual(["false", "true"]));
    await press(0);
    await waitFor(() => expect(shown()).toEqual(["true", "true"]));
    await press(1);
    await waitFor(() => expect(shown()).toEqual(["true", "false"]));

    // The first code's second change waits for its first; the other does not.
    await waitFor(() =>
      expect(writes.map((write) => write.body)).toEqual([
        { id: first?.id, active: false },
        { id: second?.id, active: false },
      ]),
    );
    writes[0]?.answer();
    await waitFor(() => expect(writes).toHaveLength(3));
    expect(writes[2]).toMatchObject({
      call: `PATCH ${path}`,
      body: { id: first?.id, active: true },
    });
    expect(shown()).toEqual(["true", "false"]);
    for (const write of writes) {
      write.answer();
    }
    await settled(client);
  },
);

test("a refused change to a code shows the saved value again", async () => {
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
    items: { before: [code], after: [{ ...code, active: false }] },
    outcome: "refused",
  });
  const client = mount(
    <BillingCodesDialog onOpenChange={() => undefined} open owner={OWNER} />,
  );
  await screen.findByText("Analysis");
  await act(async () => {
    const [input] = checkboxInputs();
    if (input === undefined) {
      throw new TypeError("No checkbox");
    }
    fireEvent.click(input);
  });
  await waitFor(() => expect(server.writes()).toHaveLength(1));
  await settled(client);
  expect(
    screen
      .getByRole("checkbox", { name: messages.common.active })
      .getAttribute("aria-checked"),
  ).toBe("true");
});

const rateOwners = [
  { owner: OWNER, path: `/v1/rates/${WORKSPACE}` },
  {
    owner: { scope: "organization", organizationId: ORGANIZATION } as const,
    path: "/v1/rate-cards",
  },
  {
    owner: {
      scope: "client",
      organizationId: ORGANIZATION,
      clientId: OTHER_WORKSPACE,
    } as const,
    path: "/v1/rate-cards",
  },
];

test.each(rateOwners)(
  "a new default table waits for the default chosen before it ($owner.scope)",
  async ({ owner, path }) => {
    const table = {
      id: "00000000-0000-7000-8000-00000000f006",
      name: "Standard",
      currency: "EUR",
      isDefault: false,
      entryCount: 1,
    };
    const writes = serveHeld(() => ({
      items: [
        table,
        {
          ...table,
          id: "00000000-0000-7000-8000-00000000f007",
          name: "Previous",
          isDefault: true,
        },
      ],
      nextCursor: null,
      arrangement: null,
    }));
    const client = mount(
      <RateManagementDialog
        onOpenChange={() => undefined}
        open
        owner={owner}
      />,
    );
    const setDefault = { name: messages.billing.rates.setAsDefault };
    const { rates } = messages.billing;
    const star = await screen.findByRole("button", setDefault);
    const starred = () =>
      screen
        .getByRole("button", setDefault)
        .closest(".group")
        ?.textContent.includes("Previous");
    expect(starred()).toBe(false);
    await act(async () => {
      fireEvent.click(star);
    });
    await waitFor(() => expect(writes).toHaveLength(1));
    // The choice shows at once: the earlier default offers the star again.
    expect(starred()).toBe(true);

    fireEvent.click(
      screen.getByRole("button", {
        name:
          owner.scope === "matter"
            ? rates.createRateTable
            : rates.createRateCard,
      }),
    );
    const name = screen.getByPlaceholderText(rates.tableNamePlaceholder);
    fireEvent.change(name, { target: { value: "New" } });
    const form = name.closest("form");
    const isDefault = form?.querySelector('input[type="checkbox"]');
    if (!form || !isDefault) {
      throw new TypeError("Missing the table form");
    }
    await act(async () => {
      fireEvent.click(isDefault);
    });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(writes.map(({ call }) => call)).toEqual([`PATCH ${path}`]);

    writes[0]?.answer();
    await waitFor(() =>
      expect(writes.map(({ call }) => call)).toEqual([
        `PATCH ${path}`,
        `PUT ${path}`,
      ]),
    );
    expect(writes[1]?.body).toMatchObject({ name: "New", isDefault: true });
    writes[1]?.answer();
    await settled(client);
  },
);

test("a code being saved keeps its choice when the dialog opens again", async () => {
  const code = {
    id: "00000000-0000-7000-8000-00000000c001",
    scope: "matter",
    type: "task",
    code: "L120",
    label: "Analysis",
    active: true,
    sortOrder: 0,
  };
  const writes = serveHeld(() => ({ items: [code] }));
  const Reopening = () => {
    const [shown, setShown] = useState(true);
    return (
      <>
        <button onClick={() => setShown((current) => !current)} type="button">
          {messages.common.close}
        </button>
        {shown && (
          <BillingCodesDialog
            onOpenChange={() => undefined}
            open
            owner={OWNER}
          />
        )}
      </>
    );
  };
  const client = mount(<Reopening />);
  await screen.findByText("Analysis");
  const press = async () =>
    await act(async () => {
      const [input] = checkboxInputs();
      if (input === undefined) {
        throw new TypeError("No checkbox");
      }
      fireEvent.click(input);
    });
  const checked = () =>
    screen
      .getByRole("checkbox", { name: messages.common.active })
      .getAttribute("aria-checked");
  await press();
  await waitFor(() => expect(checked()).toBe("false"));

  const toggle = screen.getByText(messages.common.close);
  await act(async () => {
    fireEvent.click(toggle);
  });
  expect(screen.queryByText("Analysis")).toBeNull();
  await act(async () => {
    fireEvent.click(toggle);
  });
  await screen.findByText("Analysis");
  expect(checked()).toBe("false");

  // The next change still waits for the one sent before the dialog closed.
  await press();
  await waitFor(() => expect(checked()).toBe("true"));
  expect(writes.map((write) => write.body)).toEqual([
    { id: code.id, active: false },
  ]);
  writes[0]?.answer();
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]?.body).toEqual({ id: code.id, active: true });
  writes[1]?.answer();
  await settled(client);
});

test("a rate table deleted elsewhere while open returns to the list", async () => {
  const table = {
    id: "00000000-0000-7000-8000-00000000f006",
    name: "Standard",
    currency: "EUR",
    isDefault: true,
    entryCount: 0,
  };
  const kept = { ...table, id: `${table.id.slice(0, -1)}7`, name: "Partner" };
  const lists = { before: [table, kept], after: [kept] };
  let deleted = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (pathname.endsWith("/get-full-organization")) {
        return Response.json({ id: ORGANIZATION, name: "Org", members: [] });
      }
      return pathname === `/v1/rates/${WORKSPACE}`
        ? Response.json({ items: deleted ? lists.after : lists.before })
        : Response.json({ items: [], arrangement: null });
    },
    { preconnect: () => undefined },
  );
  const client = mount(
    <RateManagementDialog onOpenChange={() => undefined} open owner={OWNER} />,
  );
  const row = await screen.findByText("Standard");
  await act(async () => {
    fireEvent.click(row);
  });
  await screen.findByRole("button", { name: messages.billing.rates.addRate });

  deleted = true;
  await act(async () => {
    await client.invalidateQueries({
      queryKey: rateTablesOptions(ownerGrant(RATE_CARD_READ_PERMISSION), {
        owner: OWNER,
      }).queryKey,
    });
  });
  await screen.findByText("Partner");
  expect(screen.queryByText("Standard")).toBeNull();
  expect(
    screen.queryByRole("button", { name: messages.billing.rates.addRate }),
  ).toBeNull();
});

const RATE_TABLE = {
  id: "00000000-0000-7000-8000-00000000f006",
  name: "Standard",
  currency: "EUR",
  isDefault: true,
  entryCount: 3,
};
const RATE_ENTRY = {
  id: "00000000-0000-7000-8000-00000000f016",
  userId: USER,
  role: null,
  userImage: null,
  userName: "Ada Example",
  hourlyRate: 12_000,
  activityCode: null,
  activityLabel: null,
  effectiveFrom: "2026-01-01",
  effectiveTo: null,
};

const confirmedDeletes = [
  {
    item: "rate table",
    trigger: messages.billing.rates.deleteRateTable,
    itemName: RATE_TABLE.name,
    openItem: async () => {
      await screen.findByText(RATE_TABLE.name);
    },
    sent: { id: RATE_TABLE.id },
  },
  {
    item: "rate",
    trigger: messages.billing.rates.deleteRate,
    itemName: RATE_ENTRY.userName,
    openItem: async () => {
      const table = await screen.findByText(RATE_TABLE.name);
      await act(async () => {
        fireEvent.click(table);
      });
      await screen.findByText(RATE_ENTRY.userName);
    },
    sent: { id: RATE_ENTRY.id },
  },
];

test.each(confirmedDeletes)(
  "a $item is deleted once, after its confirmation, and a refusal stays visible",
  async ({ trigger, itemName, openItem, sent }) => {
    const deletes: unknown[] = [];
    let refuse = true;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (request.method === "DELETE") {
          deletes.push(await request.json());
          return refuse
            ? Response.json({ message: "Refused" }, { status: 409 })
            : Response.json({});
        }
        if (pathname.endsWith("/get-full-organization")) {
          return Response.json({ id: ORGANIZATION, name: "Org", members: [] });
        }
        if (pathname === `/v1/rates/${WORKSPACE}`) {
          return Response.json({ items: [RATE_TABLE] });
        }
        return Response.json({
          items: pathname.startsWith("/v1/rates/") ? [RATE_ENTRY] : [],
          arrangement: null,
        });
      },
      { preconnect: () => undefined },
    );
    const client = mount(
      <RateManagementDialog
        onOpenChange={() => undefined}
        open
        owner={OWNER}
      />,
    );
    await openItem();

    await openConfirmation(trigger, itemName);
    await answerConfirmation(messages.common.cancel);
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );
    expect(deletes).toEqual([]);

    await openConfirmation(trigger, itemName);
    await answerConfirmation(trigger);
    const question = within(await screen.findByRole("alertdialog"));
    expect((await question.findByRole("alert")).textContent).toBe(
      messages.common.somethingWentWrong,
    );
    expect(deletes).toEqual([expect.objectContaining(sent)]);

    refuse = false;
    await answerConfirmation(trigger);
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );
    expect(deletes).toHaveLength(2);
    await settled(client);
  },
);

test("a member is asked for no rate card or team code", async () => {
  const { calls } = serve({
    path: "/v1/rate-cards",
    items: { before: [], after: [] },
    outcome: "saved",
  });
  const owner = {
    scope: "organization",
    organizationId: ORGANIZATION,
  } as const;
  const client = mount(
    <>
      <RateManagementDialog onOpenChange={() => undefined} open owner={owner} />
      <BillingCodesDialog onOpenChange={() => undefined} open owner={owner} />
    </>,
    "member",
  );
  await settled(client);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(calls).not.toContain("GET /v1/rate-cards");
  expect(calls).not.toContain("GET /v1/firm-billing-codes");
});
