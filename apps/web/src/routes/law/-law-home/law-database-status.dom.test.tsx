import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { caseLawCorpusStatusOptions } from "@/features/case-law/queries/decisions";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { caseLawDecisionKeys } =
  await import("@/features/case-law/queries/decisions");
const { LawDatabaseStatus } =
  await import("@/routes/law/-law-home/law-database-status");

type CorpusStatus = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof caseLawCorpusStatusOptions>["queryFn"]>
  >
>;

const NOW = new Date("2026-11-29T09:00:00.000Z");
const DAY_MS = 86_400_000;
const daysAgo = (days: number) =>
  new Date(NOW.getTime() - days * DAY_MS).toISOString();

const source = (
  adapterKey: string,
  name: string,
  publicHomeUrl: string,
  state: "current" | "delayed" | "stalled",
  lastSyncAt: string,
): CorpusStatus["sources"][number] => ({
  adapterKey,
  name,
  publicHomeUrl,
  health: { state, lastSyncAt },
  lastSyncAt,
});

/** Five main sources four days behind, and a small collection ten days behind. */
const PAUSED = {
  decisions: 1_068_464,
  updatedAt: daysAgo(4),
  health: "delayed",
  latestSourceSyncAt: daysAgo(4),
  sourcesBehind: 6,
  ingestionRun: { state: "running" },
  sources: [
    source(
      "cz-regional",
      "Okresní, krajské a vrchní soudy",
      "https://rozhodnuti.justice.cz",
      "delayed",
      daysAgo(4),
    ),
    source(
      "cz-nss",
      "Nejvyšší správní soud",
      "https://vyhledavac.nssoud.cz",
      "delayed",
      daysAgo(4),
    ),
    source(
      "cz-us",
      "Ústavní soud",
      "https://nalus.usoud.cz",
      "delayed",
      daysAgo(4),
    ),
    source(
      "cz-ns",
      "Nejvyšší soud",
      "https://rozhodnuti.nsoud.cz",
      "delayed",
      daysAgo(4),
    ),
    source(
      "cz-uohs",
      "Úřad pro ochranu hospodářské soutěže",
      "https://uohs.gov.cz",
      "delayed",
      daysAgo(4),
    ),
    source(
      "cz-ns-sbirka",
      "Nejvyšší soud",
      "https://sbirka.nsoud.cz",
      "stalled",
      daysAgo(10),
    ),
  ],
} as const satisfies CorpusStatus;

const CURRENT = {
  ...PAUSED,
  health: "current",
  latestSourceSyncAt: daysAgo(0.25),
  sourcesBehind: 0,
  sources: [
    source(
      "cz-ns",
      "Nejvyšší soud",
      "https://rozhodnuti.nsoud.cz",
      "current",
      daysAgo(0.25),
    ),
    source(
      "cz-us",
      "Ústavní soud",
      "https://nalus.usoud.cz",
      "current",
      daysAgo(0.25),
    ),
  ],
} as const satisfies CorpusStatus;

const rootRoute = createRootRoute();
const router = createRouter({
  history: createMemoryHistory({ initialEntries: ["/law"] }),
  routeTree: rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: "/law/coverage" }),
  ]),
});

const mount = (status: CorpusStatus) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(caseLawDecisionKeys.status("CZE"), status);
  return render(
    <RouterContextProvider router={router}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <LawDatabaseStatus country="CZE" />
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </RouterContextProvider>,
  );
};

const trigger = () => screen.getByRole("button");

beforeEach(() => {
  setSystemTime(NOW);
});
afterEach(async () => {
  setSystemTime();
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("the case-law freshness badge", () => {
  test("names its subject, how long ago it was updated and how many sources are behind", () => {
    mount(PAUSED);

    expect(trigger().textContent).toBe(
      "Case law updated 4 days ago · 6 sources behind",
    );
    // The state is spoken too, so the dot's colour is never the only signal.
    expect(trigger().getAttribute("aria-label")).toBe(
      "Case law updated 4 days ago · 6 sources behind. Delayed",
    );
  });

  test("one stalled collection never holds back the country's update time", async () => {
    mount({
      ...CURRENT,
      health: "delayed",
      latestSourceSyncAt: daysAgo(0.25),
      sourcesBehind: 1,
      sources: [
        ...CURRENT.sources,
        source(
          "cz-ns-sbirka",
          "Nejvyšší soud",
          "https://sbirka.nsoud.cz",
          "stalled",
          daysAgo(17),
        ),
      ],
    });

    expect(trigger().textContent).toBe(
      "Case law updated 6 hours ago · 1 source behind",
    );
    await act(async () => {
      fireEvent.click(trigger());
    });
    // The source behind keeps its own time in the details.
    const list = screen.getByRole("list", { name: "Sources not up to date" });
    expect(list.querySelector("li")?.textContent).toBe(
      "Nejvyšší soud · sbirka.nsoud.cz17 days ago",
    );
  });

  test("states a current country by its recent update", () => {
    mount(CURRENT);

    expect(trigger().textContent).toBe("Case law updated 6 hours ago");
    expect(trigger().getAttribute("aria-label")).toBe(
      "Case law updated 6 hours ago. Checked recently",
    );
  });

  test.each([
    ["snapshot", "Case law from a fixed snapshot"],
    ["disabled", "Case law updates switched off"],
    ["unknown", "Case law update time unknown"],
  ] as const)("a %s country says why it has no update time", (health, text) => {
    mount({
      ...PAUSED,
      health,
      latestSourceSyncAt: null,
      sourcesBehind: 0,
      sources: [],
    });

    expect(trigger().textContent).toBe(text);
  });

  test("a country whose only source never synced is behind with no update time", () => {
    mount({
      ...PAUSED,
      health: "stalled",
      latestSourceSyncAt: null,
      sourcesBehind: 1,
      sources: [
        {
          adapterKey: "cz-ns-sbirka",
          name: "Nejvyšší soud",
          publicHomeUrl: "https://sbirka.nsoud.cz",
          health: { state: "not-run", lastAttemptAt: null, lastSyncAt: null },
          lastSyncAt: null,
        },
      ],
    });

    expect(trigger().getAttribute("aria-label")).toBe(
      "Case law update time unknown. Not updating",
    );
  });

  test("the details name only the sources behind, oldest first, and tell same-named ones apart", async () => {
    mount(PAUSED);
    await act(async () => {
      fireEvent.click(trigger());
    });

    const list = screen.getByRole("list", { name: "Sources not up to date" });
    const rows = [...list.querySelectorAll("li")].map((row) => row.textContent);
    expect(rows).toEqual([
      "Nejvyšší soud · sbirka.nsoud.cz10 days ago",
      "Okresní, krajské a vrchní soudy4 days ago",
      "Nejvyšší správní soud4 days ago",
      "Ústavní soud4 days ago",
      "and 2 more sources",
    ]);
    expect(screen.getByText("0 of 6")).toBeDefined();
  });

  test("a current country lists no sources behind", async () => {
    mount(CURRENT);
    await act(async () => {
      fireEvent.click(trigger());
    });

    expect(
      screen.queryByRole("list", { name: "Sources not up to date" }),
    ).toBeNull();
    expect(screen.getByText("2 of 2")).toBeDefined();
  });

  test("Czechia counts only the five standing sources in the badge details", async () => {
    const lastSyncAt = daysAgo(12);
    mount({
      ...CURRENT,
      sources: [
        ...PAUSED.sources
          .slice(0, 5)
          .map(({ adapterKey, name, publicHomeUrl }) =>
            source(adapterKey, name, publicHomeUrl, "current", daysAgo(0.25)),
          ),
        {
          ...PAUSED.sources[5],
          lastSyncAt,
          health: { state: "on-request", lastSyncAt, failure: null },
        },
      ],
    });

    expect(trigger().getAttribute("aria-label")).toBe(
      "Case law updated 6 hours ago. Checked recently",
    );
    await act(async () => {
      fireEvent.click(trigger());
    });

    expect(
      screen.queryByRole("list", { name: "Sources not up to date" }),
    ).toBeNull();
    expect(screen.getByText("5 of 5")).toBeDefined();
  });

  test("only regularly updated sources count toward recent checks", async () => {
    mount({
      ...CURRENT,
      sources: [
        CURRENT.sources[0],
        { ...CURRENT.sources[1], health: { state: "disabled" } },
        { ...PAUSED.sources[1], health: { state: "snapshot" } },
      ],
    });
    await act(async () => {
      fireEvent.click(trigger());
    });

    expect(
      screen.getByText("Regularly updated sources checked recently"),
    ).toBeDefined();
    expect(screen.getByText("1 of 1")).toBeDefined();
  });

  test("a failing source says since when, not how long ago it last synced", async () => {
    mount({
      ...PAUSED,
      sources: [
        {
          ...source(
            "cz-us",
            "Ústavní soud",
            "https://nalus.usoud.cz",
            "delayed",
            daysAgo(4),
          ),
          health: {
            state: "failing",
            since: daysAgo(3),
            failedAttempts: 6,
            lastSyncAt: daysAgo(4),
          },
        },
      ],
    });
    await act(async () => {
      fireEvent.click(trigger());
    });

    const list = screen.getByRole("list", { name: "Sources not up to date" });
    expect(list.querySelector("li")?.textContent).toBe(
      "Ústavní soudUpdates failing since Nov 26, 2026",
    );
  });

  test("a source nothing asks says since when it last ran", async () => {
    mount({
      ...PAUSED,
      sources: [
        {
          ...source(
            "cz-us",
            "Ústavní soud",
            "https://nalus.usoud.cz",
            "stalled",
            daysAgo(60),
          ),
          health: {
            state: "not-run",
            lastAttemptAt: daysAgo(60),
            lastSyncAt: daysAgo(60),
          },
        },
      ],
    });
    await act(async () => {
      fireEvent.click(trigger());
    });

    const list = screen.getByRole("list", { name: "Sources not up to date" });
    expect(list.querySelector("li")?.textContent).toBe(
      "Ústavní soudNot run since Sep 30, 2026",
    );
  });

  test("ingestion that has stopped says so, with the day its figures date from", async () => {
    mount({
      ...PAUSED,
      ingestionRun: { state: "not-running", lastEventAt: daysAgo(4) },
    });
    await act(async () => {
      fireEvent.click(trigger());
    });

    expect(
      screen.getByText("Scheduled updates have not run since Nov 25, 2026."),
    ).toBeDefined();
  });
});
