import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  PROVISION_CITING_FILTER_LIMITS,
  PROVISION_CITING_SNAPSHOT_LIMIT,
} from "@stll/api-contract/provision-citing-decisions";
import { DECISION_DATE_VERSION_BASIS } from "@stll/api-contract/provision-version-basis";
import { PROVISION_LINK_TRACKINGS } from "@stll/api-contract/statute-citation-tracking";
import type { UiLocale } from "@stll/locales";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { readProvisionCitingSearch } from "@/features/statutes/statute-page-search";
import type { ProvisionCitingSearch } from "@/features/statutes/statute-page-search";
import type { api } from "@/lib/api";
import type { PublicLawData } from "@/lib/public-law-api";
import { toSafeId } from "@/lib/safe-id";

import type { CitingDecisionRow } from "./provision-citing-decisions";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { useState } = await import("react");
const { createTranslator, IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { buildFormattingLocale, buildMessageLocale } =
  await import("@/i18n/i18n-store");
const {
  citingDecisionsInfiniteOptions,
  topCitingDecisionsOptions,
  statuteCitationCountsOptions,
} = await import("@/features/statutes/queries/citing-decisions");
const { ProvisionCitingDecisions, useProvisionCitations } =
  await import("./provision-citing-decisions");
const en = (await import("@/i18n/langs/en.json")).default;
const ar = (await import("@/i18n/langs/ar.json")).default;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const provision = {
  anchorId: "s13",
  eli: "/eli/cz/sb/1993/1",
  jurisdiction: "CZE",
};
const citingDecisionKey = {
  anchor: provision.anchorId,
  eli: provision.eli,
  jurisdiction: provision.jurisdiction,
};
const initialFilters = readProvisionCitingSearch({});
const currentVersionValidFrom = "2022-01-01";
const makeDecision = (id: string, caseNumber: string) =>
  ({
    decisionId: toSafeId<"caseLawDecision">(id),
    caseNumber,
    slug: caseNumber.replaceAll("/", "-"),
    court: "Supreme Court",
    courtAbbreviation: "SC",
    sourceUrl: null,
    courtTier: "supreme",
    mentionCount: 1,
    snippetCitation: null,
    country: "CZE",
    language: "cs",
    decisionDate: "2020-01-01",
    versionBasis: DECISION_DATE_VERSION_BASIS,
    versionValidFrom: null,
    inferredVersionCandidate: {
      type: "inferred",
      kind: "decision_date",
      versionValidFrom: null,
    },
    citationAuthority: 1,
    sentenceText: `Decision ${caseNumber} applies § 13.`,
    spanStart: 0,
    spanEnd: 5,
    languageAlternates: [],
  }) satisfies CitingDecisionRow;

const firstDecision = makeDecision(
  "00000000-0000-4000-8000-000000000011",
  "1 C 11/2020",
);
const leadingDecision = makeDecision(
  "00000000-0000-4000-8000-000000000012",
  "2 C 12/2020",
);
type CitingPage = PublicLawData<
  (typeof api.case.provisions)["citing-decisions"]["post"]
>;
const page = (
  items: CitingDecisionRow[],
  nextCursor: string | null = null,
  snapshot: CitingPage["snapshot"] = null,
  limit = 10,
) =>
  ({
    items,
    limit,
    nextCursor,
    snapshot,
    tracking: "partly_tracked",
  }) satisfies CitingPage;

const createClient = (leading: CitingDecisionRow[] = []) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // The leading read settles first here, so each test drives the list's own.
  client.setQueryData(
    topCitingDecisionsOptions(citingDecisionKey).queryKey,
    leading,
  );
  client.setQueryData(statuteCitationCountsOptions(provision).queryKey, {
    status: "ready",
    tracking: "partly_tracked",
    provisions: [{ anchor: provision.anchorId, decisionCount: 1 }],
  });
  clients.push(client);
  return client;
};

const mount = async ({
  client,
  locale = "en",
  messages = en,
  filters = initialFilters,
  onFiltersChange = () => undefined,
  holdsFilters = false,
  nextAnchor,
}: {
  client: InstanceType<typeof QueryClient>;
  locale?: UiLocale;
  messages?: typeof en;
  filters?: ProvisionCitingSearch;
  onFiltersChange?: (filters: ProvisionCitingSearch) => void;
  /** Feed each change back as the new filters, as the page's address does. */
  holdsFilters?: boolean;
  nextAnchor?: string;
}) => {
  const formattingLocale = buildFormattingLocale({
    lang: locale,
    region: "",
    regionalFormat: "auto",
    calendar: "auto",
    numberingSystem: "auto",
    weekStart: "auto",
  });
  const messageLocale = buildMessageLocale({
    lang: locale,
    region: "",
    regionalFormat: "auto",
    numberingSystem: "auto",
  });
  const Host = () => {
    const [held, setHeld] = useState(filters);
    const [anchorId, setAnchorId] = useState(provision.anchorId);
    const citations = useProvisionCitations({ ...provision, anchorId });
    return (
      <>
        {nextAnchor !== undefined && (
          <button type="button" onClick={() => setAnchorId(nextAnchor)}>
            {nextAnchor}
          </button>
        )}
        <ProvisionCitingDecisions
          citations={citations}
          currentVersionValidFrom={currentVersionValidFrom}
          filters={holdsFilters ? held : filters}
          onFiltersChange={(next) => {
            onFiltersChange(next);
            setHeld(next);
          }}
        />
      </>
    );
  };
  const root = router.createRootRoute({ component: Host });
  const appRouter = router.createRouter({
    routeTree: root,
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={messageLocale} messages={messages} timeZone="UTC">
        <FormattingProvider locale={formattingLocale} timeZone="UTC">
          <router.RouterProvider router={appRouter} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const seedPages = (
  client: InstanceType<typeof QueryClient>,
  pages: CitingPage[],
  pageParams: (string | null)[],
  filters: ProvisionCitingSearch = initialFilters,
) => {
  client.setQueryData(
    citingDecisionsInfiniteOptions(citingDecisionKey, filters).queryKey,
    {
      pageParams,
      pages,
    },
  );
};

const seed = (
  client: InstanceType<typeof QueryClient>,
  items: CitingDecisionRow[],
  nextCursor: string | null = null,
  filters: ProvisionCitingSearch = initialFilters,
  snapshot: CitingPage["snapshot"] = null,
  limit = 10,
) =>
  seedPages(
    client,
    [page(items, nextCursor, snapshot, limit)],
    [null],
    filters,
  );

for (const tracking of PROVISION_LINK_TRACKINGS) {
  test(`an empty list that is ${tracking} does not say that nothing cites the provision`, async () => {
    const client = createClient();
    seedPages(client, [{ ...page([]), tracking }], [null]);
    const ui = await mount({ client });

    expect(ui.container.textContent).toBe("");
  });
}

test("an empty first page with another behind it does not say that nothing cites the provision", async () => {
  const client = createClient();
  seed(client, [], "page-2");
  const ui = await mount({ client });

  expect(ui.container.textContent).not.toContain(
    "No decision cites this provision yet.",
  );
  expect(ui.queryByRole("status")).toBeNull();
  expect(ui.getByRole("heading")).toBeTruthy();
  expect(ui.getByRole("button", { name: en.common.loadMore })).toBeTruthy();
});

for (const [locale, messages] of [
  ["en", en],
  ["ar", ar],
] as const) {
  test(`${locale}: an unread anchor still offers retry when refreshing the cached counts fails`, async () => {
    const client = createClient();
    seed(client, [firstDecision]);
    client.setQueryData(
      statuteCitationCountsOptions(provision).queryKey,
      {
        status: "ready",
        tracking: "partly_tracked",
        provisions: [],
      },
      { updatedAt: 1 },
    );
    let attempts = 0;
    globalThis.fetch = Object.assign(
      async () =>
        ++attempts === 1
          ? Response.json({ message: "Read unavailable" }, { status: 503 })
          : Response.json({
              status: "ready",
              tracking: "partly_tracked",
              provisions: [{ anchor: provision.anchorId, decisionCount: 1 }],
            }),
      { preconnect: originalFetch.preconnect },
    );
    const ui = await mount({ client, locale, messages });
    await ui.findByRole("alert");
    expect(ui.getByRole("heading").textContent).toBe(
      messages.caseLaw.viewer.citedBy,
    );
    expect(ui.getByText(firstDecision.caseNumber)).toBeTruthy();
    fireEvent.click(ui.getByRole("button", { name: messages.common.retry }));
    await ui.findByText(locale === "ar" ? "١" : "1");
    expect(ui.queryByRole("alert")).toBeNull();
    expect(attempts).toBe(2);
  });

  test(`${locale}: retrying an empty live read never asserts absence`, async () => {
    const firstRead = Promise.withResolvers<Response>();
    let attempts = 0;
    globalThis.fetch = Object.assign(
      async () => {
        attempts += 1;
        return attempts === 1 ? firstRead.promise : Response.json(page([]));
      },
      { preconnect: originalFetch.preconnect },
    );
    const ui = await mount({ client: createClient(), locale, messages });

    expect(ui.container.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => {
      firstRead.resolve(
        Response.json({ message: "Read unavailable" }, { status: 503 }),
      );
    });
    await waitFor(() => expect(ui.queryByRole("alert") === null).toBe(false));
    fireEvent.click(ui.getByRole("button", { name: messages.common.retry }));
    await waitFor(() => expect(ui.container.textContent).toBe(""));
    expect(attempts).toBe(2);
  });

  test(`${locale}: cached citing decisions render and submit canonical filters`, async () => {
    const client = createClient();
    seedPages(
      client,
      [page([firstDecision]), page([firstDecision])],
      [null, "previous-cursor"],
    );
    const changes: ProvisionCitingSearch[] = [];
    const ui = await mount({
      client,
      locale,
      messages,
      onFiltersChange: (nextFilters) => {
        changes.push(nextFilters);
      },
    });

    expect(ui.getAllByRole("link", { name: /1 C 11\/2020/u })).toHaveLength(1);
    fireEvent.change(
      ui.getByRole("searchbox", { name: messages.common.court }),
      {
        target: { value: " Supreme Court " },
      },
    );
    fireEvent.change(
      ui.getByRole("spinbutton", {
        name: messages.statutes.citingDecisionsYear,
      }),
      { target: { value: "2020" } },
    );
    fireEvent.click(ui.getByRole("button", { name: messages.common.filter }));
    expect(changes.at(-1)).toEqual({
      citingCourt: "Supreme Court",
      citingYear: 2020,
      citingSort: "newest",
    });
    expect(ui.getByRole("link", { name: /1 C 11\/2020/u })).toBeTruthy();

    fireEvent.click(ui.getByRole("combobox", { name: messages.common.sort }));
    const citationSort = await ui.findByRole("option", {
      name: messages.statutes.citingDecisionsSortCitations,
    });
    fireEvent.pointerDown(citationSort, { pointerType: "mouse" });
    fireEvent.click(citationSort, { detail: 1 });
    expect(changes.at(-1)).toEqual({
      citingSort: "citations",
    });
  });

  test(`${locale}: an explicit zero hides the citing section without a note`, async () => {
    const client = createClient();
    seed(client, []);
    client.setQueryData(statuteCitationCountsOptions(provision).queryKey, {
      status: "ready",
      tracking: "partly_tracked",
      provisions: [{ anchor: provision.anchorId, decisionCount: 0 }],
    });
    const ui = await mount({ client, locale, messages });
    expect(ui.container.textContent).toBe("");
    expect(ui.container.querySelector('[aria-busy="true"]')).toBeNull();
  });

  test(`${locale}: capped citation snapshot shows its count and has no load more`, async () => {
    const client = createClient();
    const filters = readProvisionCitingSearch({ citingSort: "citations" });
    seed(
      client,
      [firstDecision],
      null,
      filters,
      { type: "capped", limit: PROVISION_CITING_SNAPSHOT_LIMIT },
      PROVISION_CITING_SNAPSHOT_LIMIT,
    );
    const ui = await mount({ client, locale, messages, filters });
    const localizedCount = locale === "ar" ? "١" : "1";
    const localizedLimit = locale === "ar" ? "٢٠٠" : "200";
    const capNotice = ui.getByText(
      (_, element) =>
        element?.tagName === "P" &&
        element.textContent.includes(localizedCount) &&
        element.textContent.includes(localizedLimit),
    );

    const messageLocale = buildMessageLocale({
      lang: locale,
      region: "",
      regionalFormat: "auto",
      numberingSystem: "auto",
    });
    const t = createTranslator({ locale: messageLocale, messages });
    expect(capNotice.textContent).toBe(
      t("statutes.citingDecisionsSnapshotCapped", {
        count: 1,
        limit: localizedLimit,
      }),
    );
    expect(
      ui.queryByRole("button", { name: messages.common.loadMore }),
    ).toBeNull();
  });

  test(`${locale}: complete citation snapshot has no cap notice or load more`, async () => {
    const client = createClient();
    const filters = readProvisionCitingSearch({ citingSort: "citations" });
    seed(
      client,
      [firstDecision],
      null,
      filters,
      { type: "complete", limit: PROVISION_CITING_SNAPSHOT_LIMIT },
      PROVISION_CITING_SNAPSHOT_LIMIT,
    );
    const ui = await mount({ client, locale, messages, filters });

    // The row's snippet is the only paragraph: no cap notice beside the list.
    expect(
      ui
        .queryAllByText((_, element) => element?.tagName === "P")
        .map((element) => element.textContent),
    ).toEqual([firstDecision.sentenceText]);
    expect(
      ui.queryByRole("button", { name: messages.common.loadMore }),
    ).toBeNull();
  });

  test(`${locale}: leading decisions head one list, each decision once and marked`, async () => {
    const client = createClient([leadingDecision]);
    seed(client, [firstDecision, leadingDecision]);
    const ui = await mount({ client, locale, messages });

    const rows = [...ui.container.querySelectorAll("li")];
    expect(rows.map((row) => row.textContent.includes("2 C 12/2020"))).toEqual([
      true,
      false,
    ]);
    expect(
      rows.map((row) =>
        row.textContent.includes(messages.statutes.leadingDecision),
      ),
    ).toEqual([true, false]);
  });

  test(`${locale}: a court filter keeps its own order and still marks a leading decision`, async () => {
    const filters = readProvisionCitingSearch({ citingCourt: "Supreme" });
    const client = createClient([leadingDecision]);
    seed(client, [firstDecision, leadingDecision], null, filters);
    const ui = await mount({ client, locale, messages, filters });

    const rows = [...ui.container.querySelectorAll("li")];
    expect(rows.map((row) => row.textContent.includes("1 C 11/2020"))).toEqual([
      true,
      false,
    ]);
    expect(
      rows.map((row) =>
        row.textContent.includes(messages.statutes.leadingDecision),
      ),
    ).toEqual([false, true]);
  });
}

test("a court in the address can be cleared before any links are seen", async () => {
  const client = createClient();
  client.setQueryData(statuteCitationCountsOptions(provision).queryKey, {
    status: "building",
  });
  const filters = readProvisionCitingSearch({ citingCourt: "District Court" });
  seed(client, [], null, filters);
  const ui = await mount({ client, filters, holdsFilters: true });
  expect(ui.queryByRole("status")?.textContent).toBe(
    en.search.noResults.replace("{query}", "District Court"),
  );
  seed(client, [firstDecision]);
  fireEvent.click(ui.getByRole("button", { name: en.common.clearSearch }));
  await ui.findByText(firstDecision.caseNumber);
  expect(ui.queryByRole("status")).toBeNull();
});

test("a year in the address can be cleared even when ready counts omit the anchor", async () => {
  const client = createClient();
  seed(client, []);
  client.setQueryData(statuteCitationCountsOptions(provision).queryKey, {
    status: "ready",
    tracking: "partly_tracked",
    provisions: [],
  });
  const filters = readProvisionCitingSearch({ citingYear: 2023 });
  seed(client, [], null, filters);
  const ui = await mount({ client, filters, holdsFilters: true });
  expect(ui.queryByRole("status")?.textContent).toBe(
    en.workspaces.views.noFilterResults,
  );
  expect(ui.queryByText(en.workspaces.views.noFilterResultsHint)).toBeNull();
  fireEvent.click(ui.getByRole("button", { name: en.common.clearFilters }));
  await waitFor(() => expect(ui.container.textContent).toBe(""));
});

test("retry after a failed second page requests its cursor and appends the rows", async () => {
  const client = createClient();
  seed(client, [firstDecision], "page-2");
  const cursors: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = input instanceof Request ? await input.text() : init?.body;
      const body: unknown = typeof raw === "string" ? JSON.parse(raw) : {};
      const cursor =
        typeof body === "object" && body !== null && "cursor" in body
          ? body.cursor
          : null;
      cursors.push(cursor);
      if (cursors.length === 1) {
        return Response.json({ message: "Read unavailable" }, { status: 503 });
      }
      return Response.json(
        cursor === "page-2"
          ? page([leadingDecision])
          : page([firstDecision], "page-2"),
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  const ui = await mount({ client });
  fireEvent.click(ui.getByRole("button", { name: en.common.loadMore }));
  await ui.findByRole("alert");
  fireEvent.click(ui.getByRole("button", { name: en.common.retry }));
  await waitFor(() => expect(ui.queryByRole("alert") === null).toBe(true));
  expect(cursors).toEqual(["page-2", "page-2"]);
  const rows = ui.getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows.at(0)?.textContent).toContain(firstDecision.caseNumber);
  expect(rows.at(1)?.textContent).toContain(leadingDecision.caseNumber);
});

test("changing provision drops an unsubmitted court draft and year validation", async () => {
  const client = createClient();
  seed(client, [firstDecision]);
  const next = { ...citingDecisionKey, anchor: "s14" };
  client.setQueryData(topCitingDecisionsOptions(next).queryKey, []);
  client.setQueryData(
    citingDecisionsInfiniteOptions(next, initialFilters).queryKey,
    {
      pageParams: [null],
      pages: [page([leadingDecision])],
    },
  );
  const ui = await mount({ client, nextAnchor: next.anchor });
  const year = ui.getByRole("spinbutton", {
    name: en.statutes.citingDecisionsYear,
  });
  fireEvent.change(year, {
    target: { value: String(PROVISION_CITING_FILTER_LIMITS.yearMax + 1) },
  });
  fireEvent.click(ui.getByRole("button", { name: en.common.filter }));
  await ui.findByRole("alert");
  const court = ui.getByRole("searchbox", { name: en.common.court });
  fireEvent.change(court, { target: { value: "District Court" } });
  expect(court instanceof HTMLInputElement && court.value).toBe(
    "District Court",
  );
  fireEvent.click(ui.getByRole("button", { name: next.anchor }));
  await ui.findByText(leadingDecision.caseNumber);
  const nextCourt = ui.getByRole("searchbox", { name: en.common.court });
  expect(nextCourt instanceof HTMLInputElement && nextCourt.value).toBe("");
  expect(ui.queryByRole("alert")).toBeNull();
});

test("a list failure keeps its retry when counts become ready without the anchor", async () => {
  const client = createClient();
  const countsKey = statuteCitationCountsOptions(provision).queryKey;
  const leadingKey = topCitingDecisionsOptions(citingDecisionKey).queryKey;
  client.setQueryData(countsKey, { status: "building" });
  client.removeQueries({ queryKey: leadingKey });
  const leading = Promise.withResolvers<Response>();
  let attempts = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = input instanceof Request ? await input.text() : init?.body;
      if (typeof body === "string" && body.includes('"excerpt":"required"')) {
        return leading.promise;
      }
      return ++attempts === 1
        ? Response.json({ message: "Read unavailable" }, { status: 503 })
        : Response.json(page([firstDecision]));
    },
    { preconnect: originalFetch.preconnect },
  );
  const ui = await mount({ client });
  await ui.findByRole("alert");
  expect(client.getQueryState(leadingKey)?.status).toBe("pending");
  await act(async () => {
    client.setQueryData(countsKey, {
      status: "ready",
      tracking: "partly_tracked",
      provisions: [],
    });
    leading.resolve(Response.json(page([])));
  });
  await waitFor(() =>
    expect(client.getQueryState(leadingKey)?.status).toBe("success"),
  );
  fireEvent.click(ui.getByRole("button", { name: en.common.retry }));
  await ui.findByText(firstDecision.caseNumber);
  expect(ui.queryByRole("alert")).toBeNull();
  expect(attempts).toBe(2);
});

test("a failed leading read stays retryable when ready counts omit the anchor", async () => {
  const client = createClient();
  client.setQueryData(statuteCitationCountsOptions(provision).queryKey, {
    status: "ready",
    tracking: "partly_tracked",
    provisions: [],
  });
  client.removeQueries({
    queryKey: topCitingDecisionsOptions(citingDecisionKey).queryKey,
  });
  seed(client, []);
  let attempts = 0;
  globalThis.fetch = Object.assign(
    async () =>
      ++attempts === 1
        ? Response.json({ message: "Read unavailable" }, { status: 503 })
        : Response.json(page([leadingDecision])),
    { preconnect: originalFetch.preconnect },
  );
  const ui = await mount({ client });
  await ui.findByRole("alert");
  expect(ui.queryByRole("status")).toBeNull();
  expect(ui.container.textContent).not.toContain(
    "No decision cites this provision yet.",
  );
  fireEvent.click(ui.getByRole("button", { name: en.common.retry }));
  await ui.findByText(leadingDecision.caseNumber);
  expect(ui.queryByRole("alert")).toBeNull();
  expect(attempts).toBe(2);
});

test("submitting the court keeps focus in its field, and Clear search hands it back", async () => {
  const client = createClient();
  seed(client, [firstDecision]);
  const courtFilters = readProvisionCitingSearch({
    ...initialFilters,
    citingCourt: "Supreme Court",
  });
  seed(client, [], null, courtFilters);
  const ui = await mount({ client, holdsFilters: true });
  const court = ui.getByRole("searchbox", { name: en.common.court });

  court.focus();
  fireEvent.change(court, { target: { value: " Supreme Court " } });
  fireEvent.submit(court);

  const missLine = en.search.noResults.replace(
    "{query}",
    () => "Supreme Court",
  );
  await waitFor(() => expect(ui.queryByText(missLine) === null).toBe(false));
  // The form stays mounted through its own submit.
  expect(court.isConnected).toBe(true);
  expect(document.activeElement === court).toBe(true);

  court.blur();
  fireEvent.click(ui.getByRole("button", { name: en.common.clearSearch }));
  await waitFor(() =>
    expect(ui.getAllByRole("link", { name: /1 C 11\/2020/u }).length).toBe(1),
  );
  expect(court instanceof HTMLInputElement && court.value).toBe("");
  expect(document.activeElement === court).toBe(true);
});

test("an outside filter change clears a year range warning with the fields it resets", async () => {
  const client = createClient();
  const courtFilters = readProvisionCitingSearch({
    ...initialFilters,
    citingCourt: "Supreme Court",
  });
  seed(client, [], null, courtFilters);
  seed(client, [firstDecision]);
  const ui = await mount({ client, filters: courtFilters, holdsFilters: true });
  const year = ui.getByRole("spinbutton", {
    name: en.statutes.citingDecisionsYear,
  });
  fireEvent.change(year, {
    target: { value: String(PROVISION_CITING_FILTER_LIMITS.yearMax + 1) },
  });
  fireEvent.click(ui.getByRole("button", { name: en.common.filter }));
  await waitFor(() => expect(ui.queryByRole("alert") === null).toBe(false));

  // Clearing the court search changes the filters from outside the form.
  fireEvent.click(
    await ui.findByRole("button", { name: en.common.clearSearch }),
  );
  await waitFor(() =>
    expect(ui.getAllByRole("link", { name: /1 C 11\/2020/u }).length).toBe(1),
  );
  expect(ui.queryByRole("alert")).toBeNull();
  const resetYear = ui.getByRole("spinbutton", {
    name: en.statutes.citingDecisionsYear,
  });
  expect(resetYear instanceof HTMLInputElement && resetYear.value).toBe("");
});

test("submitting a year keeps focus in the year field", async () => {
  const client = createClient();
  seed(client, [firstDecision]);
  seed(
    client,
    [firstDecision],
    null,
    readProvisionCitingSearch({ ...initialFilters, citingYear: 2020 }),
  );
  const ui = await mount({ client, holdsFilters: true });
  const year = ui.getByRole("spinbutton", {
    name: en.statutes.citingDecisionsYear,
  });
  year.focus();
  fireEvent.change(year, { target: { value: "2020" } });
  fireEvent.submit(year);

  await waitFor(() => expect(year.getAttribute("aria-valuenow")).toBe("2020"));
  expect(year.isConnected).toBe(true);
  expect(document.activeElement === year).toBe(true);
});
