import type { ComponentProps, ReactElement } from "react";

import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient, QueryClientConfig } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { IntlProvider } from "use-intl";
import * as v from "valibot";

import type {
  TimeEntry,
  TimeEntrySuggestion,
} from "@stll/api-contract/time-entry-types";
import { Temporal } from "@stll/time";

import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import { FormattingProvider } from "@/i18n/formatting-context";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { activeMemberOptions, roleOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import { toSafeId } from "@/lib/safe-id";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";

const ORGANIZATION_ID = "organization-1";
const USER_ID = "user-1";

export const TIME_ENTRY_MATTER = {
  id: toSafeId<"workspace">("matter-lease"),
  name: "Harbour lease",
  reference: "M-1",
};

export const draftTimeEntry = (overrides: Partial<TimeEntry> = {}): TimeEntry => ({
  activityCode: null,
  billable: true,
  billedMinutes: 30,
  createdAt: "2026-01-05T09:00:00.000Z",
  currency: "EUR",
  dateWorked: "2026-01-05",
  durationMinutes: 30,
  id: "entry-1",
  invoiceNarrative: null,
  narrative: "Review lease schedule",
  narrativeLanguage: null,
  noCharge: false,
  rateAtEntry: 10_000,
  returnComment: null,
  source: "manual",
  status: "draft",
  taskCode: null,
  timerStartedAt: null,
  timerStoppedAt: null,
  timezoneId: "UTC",
  updatedAt: null,
  userId: USER_ID,
  userName: "Timekeeper",
  workItemId: null,
  workItemReference: null,
  ...overrides,
});

const WRITE_BODY = v.record(v.string(), v.unknown());
const ACCEPTED = v.object({
  date: v.string(),
  decision: v.object({ type: v.literal("accept") }),
});

type TimeEntryWrite = {
  method: string;
  body: v.InferOutput<typeof WRITE_BODY>;
};

type ServeTimeEntriesOptions = {
  entries: TimeEntry[];
  /** How many entries a page of the list holds. */
  pageSize?: number;
  /** What the API suggests for a day; nothing when left out. */
  suggestionsOf?: (date: string) => TimeEntrySuggestion[];
  /** The organization settings read; refused when a test does not need it. */
  settings?: () => Response | Promise<Response>;
};

/**
 * A fake API over in-memory entries of one matter: creates and updates change
 * the rows that later reads return. Returns the writes it received.
 */
export const serveTimeEntries = ({
  entries,
  pageSize = 100,
  settings = () => new Response(null, { status: 503 }),
  suggestionsOf = () => [],
}: ServeTimeEntriesOptions): TimeEntryWrite[] => {
  const writes: TimeEntryWrite[] = [];
  const decided = new Set<unknown>();
  const undecidedOn = (date: string) =>
    suggestionsOf(date).filter(({ fingerprint }) => !decided.has(fingerprint));
  const answer = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.replace(/^.*\/v1/u, "");
    if (path === "/organization-settings") {
      return await settings();
    }
    if (/^\/rates\/[^/]+\/resolve$/u.test(path)) {
      return Response.json({ hourlyRate: 10_000, currency: "EUR" });
    }
    if (/^\/time-entries\/[^/]+\/summary$/u.test(path)) {
      const minutes = entries.reduce((sum, row) => sum + row.billedMinutes, 0);
      return Response.json({
        scope: "personal",
        entryCount: entries.length,
        totalMinutes: minutes,
        billedMinutes: minutes,
        latestDateWorked:
          entries
            .map(({ dateWorked }) => dateWorked)
            .toSorted()
            .at(-1) ?? null,
      });
    }
    if (path === "/time-entries/me/suggestions") {
      const range = new URL(request.url).searchParams;
      const startDate = range.get("startDate") ?? "2026-01-05";
      const endDate = range.get("endDate") ?? startDate;
      const days = [];
      for (
        let day = Temporal.PlainDate.from(startDate);
        Temporal.PlainDate.compare(day, endDate) <= 0;
        day = day.add({ days: 1 })
      ) {
        const items = undecidedOn(day.toString());
        // The API leaves out what has nothing pending.
        if (items.length > 0) {
          days.push({
            date: day.toString(),
            matters: [{ matter: TIME_ENTRY_MATTER, activeMinutes: 0, items }],
          });
        }
      }
      return Response.json({ startDate, endDate, days });
    }
    if (/^\/time-entries\/[^/]+\/suggestions$/u.test(path)) {
      const date =
        new URL(request.url).searchParams.get("date") ?? "2026-01-05";
      return Response.json({
        date,
        activeMinutes: 0,
        loggedMinutes: 0,
        items: undecidedOn(date),
      });
    }
    if (/^\/time-entries\/[^/]+\/suggestions\/decisions$/u.test(path)) {
      const body = v.parse(WRITE_BODY, await request.json());
      writes.push({ method: "DECIDE", body });
      decided.add(body["fingerprint"]);
      const accepted = v.safeParse(ACCEPTED, body);
      if (accepted.success) {
        entries.push(
          draftTimeEntry({
            id: "entry-accepted",
            dateWorked: accepted.output.date,
          }),
        );
      }
      return Response.json({
        fingerprint: body["fingerprint"],
        status: "accepted",
        timeEntryId: "entry-accepted",
      });
    }
    const one = /^\/time-entries\/[^/]+\/([^/]+)$/u.exec(path)?.[1];
    if (request.method === "GET" && one !== undefined) {
      const entry = entries.find(({ id }) => id === one);
      return entry === undefined
        ? Response.json({ code: "not_found" }, { status: 404 })
        : Response.json(entry);
    }
    if (!/^\/time-entries\/[^/]+\/?$/u.test(path)) {
      return Response.json({ code: "not_found" }, { status: 404 });
    }
    if (request.method === "GET") {
      const { searchParams } = new URL(request.url);
      const from = searchParams.get("dateFrom") ?? "";
      const to = searchParams.get("dateTo") ?? "9999";
      const inRange = entries
        .filter(({ dateWorked }) => from <= dateWorked && dateWorked <= to)
        .toSorted((a, b) => (a.dateWorked < b.dateWorked ? -1 : 1));
      // The cursor is the id of the first entry of the next page.
      const cursor = searchParams.get("cursor");
      const start = Math.max(
        inRange.findIndex(({ id }) => id === cursor),
        0,
      );
      const end = start + pageSize;
      return Response.json({
        items: inRange.slice(start, end),
        limit: pageSize,
        nextCursor: inRange.at(end)?.id ?? null,
      });
    }
    const body = v.parse(WRITE_BODY, await request.json());
    writes.push({ method: request.method, body });
    if (request.method === "PUT") {
      const created = draftTimeEntry({
        id: `entry-${entries.length + 1}`,
        billable: body["billable"] === true,
        dateWorked: String(body["dateWorked"]),
        narrative: String(body["narrative"]),
      });
      entries.push(created);
      return Response.json({ id: created.id });
    }
    const index = entries.findIndex(({ id }) => id === body["id"]);
    const current = entries.at(index);
    if (index === -1 || current === undefined) {
      return Response.json({ code: "not_found" }, { status: 404 });
    }
    const isStale =
      "expectedUpdatedAt" in body &&
      body["expectedUpdatedAt"] !== current.updatedAt;
    const isPastDraft =
      body["expectedStatus"] === "draft" && current.status !== "draft";
    if (isStale || isPastDraft) {
      return Response.json(
        { code: "version_conflict", message: "Changed" },
        { status: 409 },
      );
    }
    if (request.method === "DELETE") {
      entries.splice(index, 1);
      return Response.json({ deleted: true });
    }
    entries[index] = {
      ...current,
      billable: typeof body["billable"] === "boolean" ? body["billable"] : current.billable,
      durationMinutes:
        typeof body["durationMinutes"] === "number"
          ? body["durationMinutes"]
          : current.durationMinutes,
    };
    return Response.json({ id: current.id });
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      await answer(input instanceof Request ? input : new Request(input, init)),
    { preconnect: () => undefined },
  );
  return writes;
};

/** For the client each test builds: seeded data stays, a failed read shows. */
export const TIME_ENTRY_FORMS_CLIENT_CONFIG = {
  defaultOptions: { queries: { retry: false, staleTime: Infinity } },
} as const satisfies QueryClientConfig;

type SeedTimeEntryFormsOptions = { role?: "owner" | "member" };

/** Seeds the test's own client with what the forms read; returns it. */
export const seedTimeEntryForms = (
  client: QueryClient,
  { role = "owner" }: SeedTimeEntryFormsOptions = {},
) => {
  const caller = { organizationId: ORGANIZATION_ID, userId: USER_ID };
  client.setQueryData(roleOptions.queryKey, role);
  // The member holds no additional billing grant: their role decides.
  client.setQueryData(activeMemberOptions.queryKey, {
    id: "member-1",
    organizationId: ORGANIZATION_ID,
    role,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    userId: USER_ID,
    user: {
      id: USER_ID,
      email: "timekeeper@example.test",
      name: "Timekeeper",
      image: undefined,
    },
    billingAccess: false,
  });
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: USER_ID },
    session: {
      ...MEMBER_SESSION.session,
      userId: USER_ID,
      activeOrganizationId: ORGANIZATION_ID,
    },
  });
  client.setQueryData(workspacesNavigationOptions(caller).queryKey, {
    workspaces: [
      {
        ...TIME_ENTRY_MATTER,
        client: null,
        clientId: null,
        color: null,
        defaultViewId: null,
        lastActivityAt: new Date("2026-01-05T08:00:00.000Z"),
        status: "active" as const,
      },
    ],
    features: { timeBilling: true },
  });
  const history = groupedChatThreadsOptions({
    activeOrganizationId: ORGANIZATION_ID,
    userId: USER_ID,
  });
  client.setQueryData(history.queryKey, {
    pageParams: [history.initialPageParam],
    pages: [{ global: [], nextCursor: null, workspaces: [] }],
  });
  return client;
};

type TimeEntryFormsHostProps = {
  client: QueryClient;
  messages: ComponentProps<typeof IntlProvider>["messages"];
  children: ReactElement;
  /** The zone of the signed-in person's profile. */
  timezoneId?: string;
};

/** The app context a time entry form reads, with a router for its links. */
export const TimeEntryFormsHost = ({
  client,
  messages,
  children,
  timezoneId = "UTC",
}: TimeEntryFormsHostProps) => {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => children }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: ORGANIZATION_ID,
              email: "timekeeper@example.test",
              id: USER_ID,
              image: null,
              name: "Timekeeper",
              preferredName: null,
              timezoneId,
              wordEditShortcut: null,
            }}
          >
            <RouterProvider router={router} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
};

export const openQuickEntryScope = {
  organizationId: ORGANIZATION_ID,
  userId: USER_ID,
};
