import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import messages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { detached } from "@/lib/detached";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/law?country=cze" });
const { act, cleanup, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { latestDecisionsOptions } =
  await import("@/features/case-law/queries/decisions");
const { lawHistoryKeys } =
  await import("@/features/law-search-history/law-search-history-query");
const { legislationShelfOptions } =
  await import("@/features/statutes/queries/statutes");
const { LawHomePage } = await import("./law-home.page");

const COUNTRY = "CZE";
const ACT_TITLE = "Example Act";
const RECENT_QUERY = "contract penalty";
const HISTORY_SCOPE = {
  userId: MEMBER_SESSION.user.id,
  organizationId: "law-home-org",
};

const EMPTY_SHELF = {
  country: COUNTRY,
  recentlyInForce: [],
  enteringIntoForce: [],
};
const SHELF = {
  ...EMPTY_SHELF,
  recentlyInForce: [
    {
      id: toSafeId<"legislationDocument">("law-home-act"),
      eli: "/eli/cz/sb/2026/1",
      slug: "1-2026-sb",
      title: ACT_TITLE,
      country: COUNTRY,
      language: "cs",
      documentType: null,
      status: "current" as const,
      versionValidFrom: "2026-01-01",
    },
  ],
};

// Whatever the test does not seed stays unanswered.
beforeEach(() => {
  const unanswered = Promise.withResolvers<Response>().promise;
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => unanswered, { preconnect: () => undefined }),
  );
});
afterEach(async () => {
  await act(async () => cleanup());
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type LawHomeState = {
  history: "none" | "one-search" | "unread";
  reader?: "member" | "visitor" | "unknown";
  shelf:
    "acts" | "empty" | "failed" | "failed-refresh" | "unavailable" | "unread";
};

const historyKey = lawHistoryKeys.list({
  scope: HISTORY_SCOPE,
  filter: "all",
  country: COUNTRY,
});

const mount = async ({ history, reader = "member", shelf }: LawHomeState) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  if (reader === "unknown") {
    // A read already under way that never answers. The page's own would load
    // its code on demand and could send its request after the test has ended.
    detached(
      client.query({
        queryKey: sessionOptions.queryKey,
        queryFn: async () => await Promise.withResolvers<null>().promise,
      }),
      "law-home-test.unanswered-session",
    );
  }
  if (reader === "visitor") {
    client.setQueryData(sessionOptions.queryKey, null);
  }
  if (reader === "member") {
    client.setQueryData(sessionOptions.queryKey, {
      ...MEMBER_SESSION,
      session: {
        ...MEMBER_SESSION.session,
        activeOrganizationId: HISTORY_SCOPE.organizationId,
      },
    });
  }
  client.setQueryData(lawHistoryKeys.import(HISTORY_SCOPE), null);
  if (history !== "unread") {
    client.setQueryData(
      historyKey,
      history === "none"
        ? []
        : [
            {
              country: COUNTRY,
              firstUsedAt: "2026-01-01T12:00:00Z",
              lastUsedAt: "2026-01-02T12:00:00Z",
              useCount: 1,
              kind: "search",
              id: toSafeId<"searchHistoryEntry">("law-home-search"),
              query: RECENT_QUERY,
            },
          ],
    );
  }
  client.setQueryData(latestDecisionsOptions(COUNTRY).queryKey, {
    country: COUNTRY,
    courts: [],
  });
  const { queryKey } = legislationShelfOptions(COUNTRY);
  if (shelf === "failed-refresh") {
    client.setQueryData(queryKey, EMPTY_SHELF);
  }
  if (shelf === "failed" || shelf === "failed-refresh") {
    const failed = client.query({
      queryKey,
      queryFn: async () => {
        throw new TypeError("offline");
      },
    });
    expect(await rejectionOf(failed)).toBeInstanceOf(TypeError);
  } else if (shelf === "unavailable") {
    client.setQueryData(queryKey, {
      ...EMPTY_SHELF,
      unavailableReason: "read_failed",
    });
  } else if (shelf !== "unread") {
    client.setQueryData(queryKey, shelf === "acts" ? SHELF : EMPTY_SHELF);
  }

  const root = createRootRoute();
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/law/?country=cze"] }),
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/law/",
        component: () => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              <FormattingProvider locale="en" timeZone="UTC">
                <PendingTextIntlScope formattingLocale="en">
                  <LawHomePage />
                </PendingTextIntlScope>
              </FormattingProvider>
            </IntlProvider>
          </QueryClientProvider>
        ),
      }),
    ]),
  });
  let container: HTMLElement | undefined;
  await act(async () => {
    await router.load();
    ({ container } = render(<RouterProvider router={router} />));
  });
  await waitFor(() =>
    expect(screen.getByText(messages.lawHome.topCourts)).toBeTruthy(),
  );
  const countColumns = () =>
    container?.querySelectorAll("[data-slot=landing-columns] > section").length;
  return { client, columns: countColumns(), countColumns };
};

test("a decision links its summary and falls back to the case number", async () => {
  const { client } = await mount({ history: "none", shelf: "empty" });
  const decision = {
    id: toSafeId<"caseLawDecision">("c0123456-0000-4000-8000-111111111111"),
    citationCount: null,
    decisionType: null,
    ecli: null,
    country: COUNTRY,
    court: "Nejvyšší soud",
    caseNumber: "DEMO 1/2026",
    decisionDate: "2026-03-01",
    language: "cs",
    languageAlternates: [],
    slug: "demo-1-2026",
  };
  const title = "Rozhodnutí o nákladech";
  for (const headnote of [
    { type: "present", text: title, truncated: false },
    { type: "absent", reason: "not_published" },
  ] as const) {
    await act(async () => {
      client.setQueryData(latestDecisionsOptions(COUNTRY).queryKey, {
        country: COUNTRY,
        courts: [
          {
            court: decision.court,
            tierLabel: "supreme",
            decisions: [{ ...decision, headnote }],
          },
        ],
      });
    });
    const text = headnote.type === "present" ? title : decision.caseNumber;
    await waitFor(() =>
      expect(
        screen.getByText(text).closest("a")?.getAttribute("href"),
      ).toContain("/law/cze/cases/nejvyssi-soud/demo-1-2026"),
    );
  }
});

test("shows what moved in the law and what the reader searched for", async () => {
  const { columns } = await mount({ history: "one-search", shelf: "acts" });
  expect(columns).toBe(3);
  expect(screen.getByText(ACT_TITLE)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: new RegExp(RECENT_QUERY, "u") }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", {
      name: new RegExp(`^${messages.common.filter} · `, "u"),
    }),
  ).toBeTruthy();
});

test("leaves out the columns that have nothing to say", async () => {
  const { columns } = await mount({ history: "none", shelf: "empty" });
  expect(columns).toBe(1);
  expect(
    screen.queryByText(messages.statutes.title, {
      selector: "[data-slot=landing-columns] a *",
    }),
  ).toBeNull();
  expect(screen.queryByText(messages.lawHome.recent)).toBeNull();
});

test.each([{ reader: "visitor" }, { reader: "unknown" }] as const)(
  "never shows a history loading to a reader without one: $reader",
  async ({ reader }) => {
    const { columns } = await mount({
      history: "unread",
      reader,
      shelf: "empty",
    });
    expect(columns).toBe(1);
    expect(screen.queryByText(messages.lawHome.recent)).toBeNull();
  },
);

test("keeps the column whose last entry the reader removes", async () => {
  const { client, countColumns } = await mount({
    history: "one-search",
    shelf: "empty",
  });
  expect(countColumns()).toBe(2);
  await act(async () => {
    screen.getByRole("button", { name: messages.common.remove }).click();
    client.setQueryData(historyKey, []);
  });
  await waitFor(() =>
    expect(screen.getByText(messages.lawHome.noRecent)).toBeTruthy(),
  );
  expect(countColumns()).toBe(2);
});

test("holds the signals' place while they load", async () => {
  const { columns } = await mount({ history: "none", shelf: "unread" });
  expect(columns).toBe(2);
  expect(
    screen.getByText(messages.statutes.title, {
      selector: "[data-slot=landing-columns] a *",
    }),
  ).toBeTruthy();
});

test.each([
  { shelf: "failed" },
  { shelf: "failed-refresh" },
  { shelf: "unavailable" },
] as const)(
  "a read of the law's changes that fails says so: $shelf",
  async ({ shelf }) => {
    const { columns } = await mount({ history: "none", shelf });
    expect(columns).toBe(2);
    expect(
      screen.getByText(messages.statutes.title, {
        selector: "[data-slot=landing-columns] a *",
      }),
    ).toBeTruthy();
    expect(screen.getByText(messages.common.loadFailed)).toBeTruthy();
  },
);
