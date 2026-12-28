import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import type { TimeApprovalItem } from "@/lib/workspaces/queries/time-approvals";

GlobalRegistrator.register({ url: "http://localhost:3000/time/approvals" });

const { act, Suspense, useState } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { myTimeEntriesInfiniteOptions } =
  await import("@/lib/workspaces/queries/my-time-entries");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TimeApprovalsPage } = await import("@/routes/-time-approvals.page");

const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");

const BILLING_UNIT_MINUTES = 30;
const ORGANIZATION_ID = "organization-1";
const APPROVER_ID = "approver-1";
const MONDAY = "2026-10-26";
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  setSystemTime();
  await act(async () => {
    cleanup();
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const submitted = (
  id: string,
  overrides: Partial<TimeApprovalItem> = {},
): TimeApprovalItem =>
  ({
    id: toSafeId<"timeEntry">(id),
    activityGroup: "client",
    workspaceId: toSafeId<"workspace">("matter-lease"),
    matterName: "Harbour lease",
    userId: "user-adam",
    timekeeperName: "Adam Novak",
    dateWorked: MONDAY,
    timezoneId: "UTC",
    durationMinutes: 60,
    billedMinutes: 60,
    narrative: `Narrative ${id}`,
    billable: true,
    noCharge: false,
    rateAtEntry: cents(120_000),
    currency: "CZK",
    status: "submitted",
    approverUserId: APPROVER_ID,
    approvedByUserId: null,
    approvedAt: null,
    returnedAt: null,
    returnedByUserId: null,
    returnComment: null,
    updatedAt: null,
    ...overrides,
  }) satisfies TimeApprovalItem;

type ApiCall = {
  method: string;
  path: string;
  search: URLSearchParams;
  body: unknown;
};

const decisionCases = [{ reply: "received" }, { reply: "lost" }] as const;

/** The approval queue, approve and return endpoints over in-memory rows. */
const serveQueue = (
  initial: TimeApprovalItem[],
  {
    pageSize = 200,
    failLaterPages = false,
    returnRefusals = new Map(),
    reply,
  }: {
    reply?: (typeof decisionCases)[number]["reply"];
    pageSize?: number;
    failLaterPages?: boolean;
    /** Entries the API refuses to return, with its reason. */
    returnRefusals?: ReadonlyMap<string, string>;
  } = {},
) => {
  let queue = [...initial];
  const calls: ApiCall[] = [];
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), {
      headers: { "content-type": "application/json" },
    });
  const decisionReply = (body: unknown) => {
    if (reply === "lost") {
      throw new TypeError("Connection lost after review");
    }
    return json(body);
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const path = url.pathname.replace(/^.*\/v1/u, "");
      const text = request.method === "GET" ? "" : await request.text();
      const body: unknown = text === "" ? null : JSON.parse(text);
      calls.push({
        method: request.method,
        path,
        search: url.searchParams,
        body,
      });
      if (request.method === "GET" && path === "/time-entries/approval-queue") {
        const from = url.searchParams.get("from") ?? "";
        const to = url.searchParams.get("to") ?? "";
        const cursor = url.searchParams.get("cursor");
        if (failLaterPages && cursor !== null) {
          return new Response("unavailable", { status: 503 });
        }
        const member = url.searchParams.get("member");
        const matter = url.searchParams.get("matter");
        const inRange = queue.filter(
          (item) =>
            item.dateWorked >= from &&
            item.dateWorked <= to &&
            (member === null || item.userId === member) &&
            (matter === null || item.workspaceId === matter),
        );
        const offset = cursor === null ? 0 : Number(cursor);
        const more = offset + pageSize < inRange.length;
        return json({
          items: inRange.slice(offset, offset + pageSize),
          nextCursor: more ? String(offset + pageSize) : null,
          limit: pageSize,
          pendingCount: inRange.length,
        });
      }
      if (request.method === "POST" && path === "/time-entries/approve") {
        const { ids } = v.parse(v.object({ ids: v.array(v.string()) }), body);
        queue = queue.filter((item) => !ids.includes(item.id));
        return decisionReply({
          results: ids.map((id) => ({ id, status: "approved" })),
        });
      }
      if (
        request.method === "POST" &&
        path === "/time-entries/approval-queue/return"
      ) {
        const { ids } = v.parse(
          v.object({ ids: v.array(v.string()), comment: v.string() }),
          body,
        );
        queue = queue.filter(
          (item) => !ids.includes(item.id) || returnRefusals.has(item.id),
        );
        return decisionReply({
          results: ids.map((id) => {
            const reason = returnRefusals.get(id);
            return reason === undefined
              ? { id, status: "returned" }
              : { id, status: "refused", reason };
          }),
        });
      }
      return new Response(JSON.stringify({ code: "not_found" }), {
        status: 404,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  return calls;
};

type HarnessProps = { member: string | undefined; timezoneId: string };

const Harness = ({ member, timezoneId }: HarnessProps) => {
  const [filter, setFilter] = useState({
    date: MONDAY,
    member,
    matter: undefined as string | undefined,
  });
  return (
    <TimeApprovalsPage
      filter={filter}
      onFilterChange={setFilter}
      onThisWeek={() => setFilter({ ...filter, date: MONDAY })}
      organizationId={ORGANIZATION_ID}
      userId={APPROVER_ID}
      timezoneId={timezoneId}
    />
  );
};

const mount = (member?: string, timezoneId = "UTC") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: APPROVER_ID },
    session: {
      ...MEMBER_SESSION.session,
      userId: APPROVER_ID,
      activeOrganizationId: ORGANIZATION_ID,
    },
  });
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: ORGANIZATION_ID,
      userId: APPROVER_ID,
    }),
    { timeMinimumUnitMinutes: BILLING_UNIT_MINUTES },
  );
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: APPROVER_ID,
              activeOrganizationId: ORGANIZATION_ID,
              email: "approver@example.test",
              image: null,
              name: "Approver",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <Suspense fallback={null}>
              <Harness member={member} timezoneId={timezoneId} />
            </Suspense>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
};

const personSection = async (name: string) =>
  await screen.findByRole("region", { name });

const SELECT_ENTRY = new RegExp(
  `^${messages.billing.approval.selectEntry}: `,
  "u",
);

describe("approving time by person", () => {
  test("groups the week's submitted time by person with their totals", async () => {
    serveQueue([
      submitted("adam-1"),
      submitted("adam-2", {
        dateWorked: Temporal.PlainDate.from(MONDAY).add({ days: 1 }).toString(),
        billedMinutes: 30,
      }),
      submitted("beata-1", {
        userId: "user-beata",
        timekeeperName: "Beata Kral",
      }),
    ]);
    mount();

    const adam = await personSection("Adam Novak");
    expect(within(adam).getByText(/1 hr 30 min billed/u)).toBeTruthy();
    expect(within(adam).getAllByRole("listitem")).toHaveLength(2);
    expect(
      within(await personSection("Beata Kral")).getAllByRole("listitem"),
    ).toHaveLength(1);
  });

  test("a person the API no longer names is a former member, also in the filter", async () => {
    serveQueue([
      submitted("adam-1"),
      submitted("left-1", { userId: "user-left", timekeeperName: null }),
    ]);
    mount();

    const formerMember = messages.avt.history.formerMember;
    expect(
      within(await personSection(formerMember)).getAllByRole("listitem"),
    ).toHaveLength(1);
    expect(screen.getByRole("button", { name: formerMember })).toBeTruthy();
  });

  test("a row says why it bills other time than was logged", async () => {
    serveQueue([
      submitted("rounded", { durationMinutes: 75, billedMinutes: 90 }),
      submitted("changed", { durationMinutes: 75, billedMinutes: 60 }),
      submitted("same", { durationMinutes: 60, billedMinutes: 60 }),
    ]);
    mount();

    const adam = await personSection("Adam Novak");
    expect(
      within(adam)
        .getAllByRole("listitem")
        .map((row) => ({
          rounded: row.textContent.includes("Rounded up from 1 hr 15 min"),
          logged: row.textContent.includes("1 hr 15 min logged"),
        })),
    ).toEqual([
      { rounded: true, logged: false },
      { rounded: false, logged: true },
      { rounded: false, logged: false },
    ]);
  });

  test.each(decisionCases)(
    "approving one person's week sends only their entries and clears them (%j)",
    async ({ reply }) => {
      const toasts = spyOn(stellaToast, "add");
      try {
        const calls = serveQueue(
          [
            submitted("adam-1"),
            submitted("adam-2"),
            submitted("beata-1", {
              userId: "user-beata",
              timekeeperName: "Beata Kral",
            }),
          ],
          { reply },
        );
        mount();

        const adam = await personSection("Adam Novak");
        await act(async () => {
          fireEvent.click(
            within(adam).getByRole("button", { name: "Approve all 2 entries" }),
          );
        });

        await waitFor(() => {
          expect(
            screen.queryByRole("region", { name: "Adam Novak" }) === null,
          ).toBe(true);
        });
        const approval = calls.find(
          ({ path }) => path === "/time-entries/approve",
        );
        expect(approval?.body).toMatchObject({ ids: ["adam-1", "adam-2"] });
        expect(await personSection("Beata Kral")).toBeTruthy();
        expect(calls.filter(({ method }) => method === "POST")).toHaveLength(1);
        if (reply === "lost") {
          await waitFor(() =>
            expect(
              toasts.mock.calls.some(([toast]) => toast.type === "error"),
            ).toBe(true),
          );
        }
      } finally {
        toasts.mockRestore();
      }
    },
  );

  test("checking entries narrows a person's approval to them", async () => {
    const calls = serveQueue([submitted("adam-1"), submitted("adam-2")]);
    mount();

    const adam = await personSection("Adam Novak");
    const [first] = within(adam).getAllByRole("checkbox", {
      name: SELECT_ENTRY,
    });
    if (!first) {
      throw new Error("expected a selection checkbox");
    }
    await act(async () => {
      fireEvent.click(first);
    });
    await act(async () => {
      fireEvent.click(
        within(adam).getByRole("button", { name: "Approve 1 selected entry" }),
      );
    });

    await waitFor(() => {
      expect(
        calls.find(({ path }) => path === "/time-entries/approve")?.body,
      ).toMatchObject({
        ids: ["adam-1"],
      });
    });
    // The unchecked entry is still waiting.
    expect(
      await within(await personSection("Adam Novak")).findByRole("button", {
        name: "Approve 1 entry",
      }),
    ).toBeTruthy();
  });

  test("an entry changed after it was checked is unchecked, says so and is not approved", async () => {
    serveQueue([submitted("adam-1"), submitted("adam-2")]);
    const client = mount();
    const checkbox = async () => {
      const [first] = within(await personSection("Adam Novak")).getAllByRole(
        "checkbox",
        {
          name: SELECT_ENTRY,
        },
      );
      return first ?? panic("expected a selection checkbox");
    };
    const box = await checkbox();
    await act(async () => {
      fireEvent.click(box);
    });

    const calls = serveQueue([
      submitted("adam-1", {
        billedMinutes: 480,
        updatedAt: "2026-10-20T10:00:00.000Z",
      }),
      submitted("adam-2"),
    ]);
    await act(async () => {
      await client.invalidateQueries();
    });

    expect((await screen.findByRole("alert")).textContent).toBe(
      messages.billing.quickEntry.changed,
    );
    expect((await checkbox()).getAttribute("aria-checked")).toBe("false");
    // The choice stays narrow: the button does not turn to the whole list.
    const adam = await personSection("Adam Novak");
    expect(within(adam).queryByRole("button", { name: /Approve all/u })).toBe(
      null,
    );
    await act(async () => {
      fireEvent.click(
        within(adam).getByRole("button", { name: /^Approve 0/u }),
      );
    });
    expect(calls.filter(({ method }) => method === "POST")).toEqual([]);

    const again = await checkbox();
    await act(async () => {
      fireEvent.click(again);
    });
    await act(async () => {
      fireEvent.click(
        within(await personSection("Adam Novak")).getByRole("button", {
          name: "Approve 1 selected entry",
        }),
      );
    });
    await waitFor(() =>
      expect(
        calls.find(({ path }) => path === "/time-entries/approve")?.body,
      ).toMatchObject({
        expectedVersions: [
          { id: "adam-1", updatedAt: "2026-10-20T10:00:00.000Z" },
        ],
      }),
    );
  });

  test("when the only checked entry leaves the list, nothing is approved until the person chooses again", async () => {
    serveQueue([submitted("adam-1"), submitted("adam-2")]);
    const client = mount();
    const [first] = within(await personSection("Adam Novak")).getAllByRole(
      "checkbox",
      {
        name: SELECT_ENTRY,
      },
    );
    await act(async () => {
      fireEvent.click(first ?? panic("expected a selection checkbox"));
    });

    const calls = serveQueue([submitted("adam-2")]);
    await act(async () => {
      await client.invalidateQueries();
    });

    const adam = within(await personSection("Adam Novak"));
    await waitFor(() =>
      expect(adam.getAllByRole("listitem").length === 1).toBe(true),
    );
    await act(async () => {
      fireEvent.click(adam.getByRole("button", { name: /^Approve /u }));
    });
    expect(calls.filter(({ method }) => method === "POST")).toEqual([]);
    expect((await adam.findByRole("status")).textContent).toBe(
      "The entries you selected are no longer in this list.",
    );

    await act(async () => {
      fireEvent.click(
        adam.getByRole("button", { name: messages.common.clearSelection }),
      );
    });
    await act(async () => {
      fireEvent.click(adam.getByRole("button", { name: "Approve 1 entry" }));
    });
    await waitFor(() =>
      expect(
        calls.find(({ path }) => path === "/time-entries/approve")?.body,
      ).toMatchObject({
        ids: ["adam-2"],
      }),
    );
  });

  test("a checked entry approved in another week does not turn this week's button to the whole list", async () => {
    serveQueue([submitted("adam-1"), submitted("adam-2")]);
    mount();
    const press = async (name: string | RegExp) => {
      const button = await screen.findByRole("button", { name });
      await act(async () => {
        fireEvent.click(button);
      });
    };
    const [first] = within(await personSection("Adam Novak")).getAllByRole(
      "checkbox",
      {
        name: SELECT_ENTRY,
      },
    );
    await act(async () => {
      fireEvent.click(first ?? panic("expected a selection checkbox"));
    });

    // Returned by someone else, moved to the next week and submitted again.
    const calls = serveQueue([
      submitted("adam-1", {
        dateWorked: Temporal.PlainDate.from(MONDAY).add({ days: 7 }).toString(),
        updatedAt: "2026-10-20T10:00:00.000Z",
      }),
      submitted("adam-2"),
      submitted("adam-3"),
    ]);
    await press(messages.timesheets.week.nextWeek);
    await press("Approve 1 entry");
    await screen.findByText(messages.billing.approval.emptyWeek);
    await press(messages.timesheets.week.previousWeek);

    const adam = within(await personSection("Adam Novak"));
    await act(async () => {
      fireEvent.click(
        adam.getByRole("button", { name: /^Approve (?:\d|all)/u }),
      );
    });
    expect(calls.filter(({ method }) => method === "POST")).toHaveLength(1);
  });

  test("the main button stays busy until the list is read again", async () => {
    const calls = serveQueue([
      submitted("adam-1"),
      submitted("adam-2"),
      submitted("adam-3"),
    ]);
    mount();
    const [first] = within(await personSection("Adam Novak")).getAllByRole(
      "checkbox",
      {
        name: SELECT_ENTRY,
      },
    );
    await act(async () => {
      fireEvent.click(first ?? panic("expected a selection checkbox"));
    });
    const served = globalThis.fetch;
    const reading = Promise.withResolvers<undefined>();
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === "GET") {
          await reading.promise;
        }
        return await served(request);
      },
      { preconnect: () => undefined },
    );
    const main = async () =>
      within(await personSection("Adam Novak")).getByRole("button", {
        name: /^Approve (?:\d|all)/u,
      });
    const approve = await main();
    await act(async () => {
      fireEvent.click(approve);
    });
    const posts = () => calls.filter(({ method }) => method === "POST").length;
    await waitFor(() => expect(posts()).toBe(1));
    const busy = await main();
    await act(async () => {
      fireEvent.click(busy);
    });
    expect(busy.getAttribute("aria-busy")).toBe("true");

    await act(async () => reading.resolve(undefined));
    const next = await screen.findByRole("button", {
      name: "Approve all 2 entries",
    });
    // The second click of a double click that began on the old label.
    await act(async () => {
      fireEvent.click(next, { detail: 2 });
    });
    expect(posts()).toBe(1);
  });

  test("a person filter reads that person's entries even when others fill the first page", async () => {
    const calls = serveQueue(
      [
        submitted("beata-1", {
          userId: "user-beata",
          timekeeperName: "Beata Kral",
        }),
        submitted("adam-1"),
      ],
      { pageSize: 1 },
    );
    mount("user-adam");

    expect(await personSection("Adam Novak")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Beata Kral" })).toBeNull();
    expect(
      calls.some(
        ({ method, path, search }) =>
          method === "GET" &&
          path === "/time-entries/approval-queue" &&
          search.get("member") === "user-adam",
      ),
    ).toBe(true);
  });

  test("a filter that empties the page can still be cleared", async () => {
    serveQueue([
      submitted("adam-1"),
      submitted("beata-1", {
        userId: "user-beata",
        timekeeperName: "Beata Kral",
      }),
    ]);
    mount("user-adam");

    const adam = await personSection("Adam Novak");
    await act(async () => {
      fireEvent.click(
        within(adam).getByRole("button", { name: "Approve 1 entry" }),
      );
    });
    expect(
      await screen.findByText(messages.billing.approval.emptyWeek),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: messages.billing.approval.everyone,
        }),
      );
    });
    expect(await personSection("Beata Kral")).toBeTruthy();
  });

  test("an entry returned before shows its approver why", async () => {
    serveQueue([
      submitted("adam-1", {
        returnComment: "Split the call from the drafting",
      }),
    ]);
    mount();

    expect(
      await screen.findByText("Returned: Split the call from the drafting"),
    ).toBeTruthy();
  });

  test.each(decisionCases)(
    "returning an entry sends the reason and takes it off the page (%j)",
    async ({ reply }) => {
      const toasts = spyOn(stellaToast, "add");
      try {
        const calls = serveQueue([submitted("adam-1"), submitted("adam-2")], {
          reply,
        });
        const client = mount();
        // The reviewer's own week, cached from My week: a returned entry of
        // theirs must come back editable there.
        const { queryKey: ownWeek, meta } = myTimeEntriesInfiniteOptions(
          ORGANIZATION_ID,
          APPROVER_ID,
          { startDate: MONDAY, endDate: MONDAY },
        );
        client.getQueryCache().build(client, { queryKey: ownWeek, meta });
        client.setQueryData(ownWeek, { pages: [], pageParams: [] });

        const row = (await screen.findByText("Narrative adam-1")).closest("li");
        if (!(row instanceof HTMLElement)) {
          throw new TypeError("no row for adam-1");
        }
        await act(async () => {
          fireEvent.click(
            within(row).getByRole("button", { name: /^Actions: /u }),
          );
        });
        const returnEntry = await screen.findByRole("menuitem", {
          name: messages.billing.approval.return,
        });
        await act(async () => {
          fireEvent.click(returnEntry);
        });
        const send = () =>
          within(row).getByRole("button", {
            name: messages.billing.approval.return,
          });
        expect(send().getAttribute("aria-disabled")).toBe("true");
        await act(async () => {
          fireEvent.change(
            within(row).getByRole("textbox", {
              name: messages.billing.approval.returnComment,
            }),
            { target: { value: "  Split the call from the drafting " } },
          );
        });
        await act(async () => {
          fireEvent.click(send());
        });

        await waitFor(() => {
          expect(screen.queryByText("Narrative adam-1") === null).toBe(true);
        });
        expect(
          calls.find(
            ({ path }) => path === "/time-entries/approval-queue/return",
          )?.body,
        ).toEqual({
          ids: ["adam-1"],
          expectedVersions: [{ id: "adam-1", updatedAt: null }],
          comment: "Split the call from the drafting",
        });
        expect(screen.getByText("Narrative adam-2")).toBeTruthy();
        expect(client.getQueryState(ownWeek)?.isInvalidated).toBe(true);
        expect(calls.filter(({ method }) => method === "POST")).toHaveLength(1);
        if (reply === "lost") {
          await waitFor(() =>
            expect(
              toasts.mock.calls.some(([toast]) => toast.type === "error"),
            ).toBe(true),
          );
        }
      } finally {
        toasts.mockRestore();
      }
    },
  );

  test("checked entries are returned together with one reason in one request", async () => {
    const calls = serveQueue([
      submitted("adam-1"),
      submitted("adam-2"),
      submitted("adam-3"),
    ]);
    mount();

    const adam = await personSection("Adam Novak");
    // Nothing to return together until entries are checked.
    expect(
      within(adam).queryByRole("button", { name: /^Return \d selected/u }),
    ).toBeNull();
    const [first, , third] = within(adam).getAllByRole("checkbox", {
      name: SELECT_ENTRY,
    });
    if (!first || !third) {
      throw new Error("expected selection checkboxes");
    }
    await act(async () => {
      fireEvent.click(first);
    });
    await act(async () => {
      fireEvent.click(third);
    });
    const returnSelected = () =>
      within(adam).getByRole("button", {
        name: "Return 2 selected entries",
      });
    // A return always carries its reason.
    expect(returnSelected().getAttribute("aria-disabled")).toBe("true");
    const reasons = within(adam).getAllByRole("textbox", {
      name: messages.billing.approval.returnComment,
    });
    // The section's own reason field comes before the rows' fields.
    const [bulkReason] = reasons;
    if (!bulkReason || bulkReason.closest("li") !== null) {
      throw new Error("expected the section's reason field");
    }
    await act(async () => {
      fireEvent.change(bulkReason, {
        target: { value: " Add the hearing reference " },
      });
    });
    await act(async () => {
      fireEvent.click(returnSelected());
    });

    await waitFor(() => {
      expect(screen.queryByText("Narrative adam-1") === null).toBe(true);
    });
    expect(screen.queryByText("Narrative adam-3")).toBeNull();
    expect(screen.getByText("Narrative adam-2")).toBeTruthy();
    const returns = calls.filter(
      ({ path }) => path === "/time-entries/approval-queue/return",
    );
    expect(returns.map(({ body }) => body)).toEqual([
      {
        ids: ["adam-1", "adam-3"],
        expectedVersions: [
          { id: "adam-1", updatedAt: null },
          { id: "adam-3", updatedAt: null },
        ],
        comment: "Add the hearing reference",
      },
    ]);
    expect(calls.some(({ path }) => path === "/time-entries/approve")).toBe(
      false,
    );
  });

  test("an entry the API refuses to return stays with the reason beside it", async () => {
    serveQueue([submitted("adam-1"), submitted("adam-2")], {
      returnRefusals: new Map([["adam-2", "running_timer"]]),
    });
    mount();

    const adam = await personSection("Adam Novak");
    for (const checkbox of within(adam).getAllByRole("checkbox", {
      name: SELECT_ENTRY,
    })) {
      await act(async () => {
        fireEvent.click(checkbox);
      });
    }
    const [bulkReason] = within(adam).getAllByRole("textbox", {
      name: messages.billing.approval.returnComment,
    });
    if (!bulkReason) {
      throw new Error("expected the section's reason field");
    }
    await act(async () => {
      fireEvent.change(bulkReason, { target: { value: "Split the call" } });
    });
    await act(async () => {
      fireEvent.click(
        within(adam).getByRole("button", { name: "Return 2 selected entries" }),
      );
    });

    await waitFor(() => {
      expect(screen.queryByText("Narrative adam-1") === null).toBe(true);
    });
    const refused = (await screen.findByText("Narrative adam-2")).closest("li");
    if (!(refused instanceof HTMLElement)) {
      throw new TypeError("no row for adam-2");
    }
    // In return wording, never the approval's.
    expect(within(refused).getByRole("alert").textContent).toBe(
      messages.billing.approval.returnRefusals.runningTimer,
    );
    expect(
      within(refused).queryByText(
        messages.billing.approval.refusals.runningTimer,
      ),
    ).toBeNull();
  });

  test("a later page that fails to load says so and keeps the loaded entries", async () => {
    serveQueue([submitted("adam-1"), submitted("adam-2")], {
      pageSize: 1,
      failLaterPages: true,
    });
    const toasts = spyOn(stellaToast, "add");
    try {
      mount();

      expect(await personSection("Adam Novak")).toBeTruthy();
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: messages.common.loadMore }),
        );
      });

      await waitFor(() => {
        expect(toasts).toHaveBeenCalled();
      });
      expect(await personSection("Adam Novak")).toBeTruthy();
    } finally {
      toasts.mockRestore();
    }
  });

  test("an empty week says where submitted time will appear", async () => {
    serveQueue([]);
    mount();
    expect(
      await screen.findByText(messages.billing.approval.emptyWeek),
    ).toBeTruthy();
  });
});

test.each([
  { timezoneId: "Pacific/Pago_Pago", today: "2026-10-27" },
  { timezoneId: "Pacific/Kiritimati", today: "2026-10-29" },
])(
  "the week's calendar marks today in $timezoneId, the page's zone",
  async ({ timezoneId, today }) => {
    setSystemTime(new Date("2026-10-28T10:30:00.000Z"));
    serveQueue([]);
    mount(undefined, timezoneId);
    fireEvent.click(await screen.findByRole("button", { name: /26 Oct/u }));
    // The floating calendar is not laid out here, so it has no visible roles.
    await waitFor(() =>
      expect(
        document.querySelector(
          `button[data-date="${today}"][aria-current="date"]`,
        ) === null,
      ).toBe(false),
    );
  },
);
