import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { getAllByRole, getByRole } from "@testing-library/dom";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { caseLawCoverageAnchor } from "@/features/case-law/case-law-jurisdiction";
import {
  caseLawCorpusStatusOptions,
  caseLawCoverageOptions,
} from "@/features/case-law/queries/decisions";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";
import { CaseLawCoveragePage } from "@/routes/law/-law-coverage/coverage.page";

import {
  COVERAGE,
  CZECHIA,
  IN_PREPARATION,
  NEARLY_COMPLETE,
  NEVER_MEASURED,
} from "./coverage-page.fixture";
import type { CaseLawCoverageSource } from "./coverage.logic";

const SNAPSHOT: CaseLawCoverageSource = {
  ...NEARLY_COMPLETE,
  adapterKey: "pl-nsa",
  health: { state: "snapshot" },
  edition: { type: "snapshot", snapshotDate: "2025-03-06" },
};

const rootRoute = createRootRoute();

/**
 * A router for a static render: the page links every country and court to
 * the case list, so a `Link` needs a route to resolve its href against.
 * Nothing here matches or loads, which keeps the render synchronous.
 */
const testRouter = () =>
  createRouter({
    history: createMemoryHistory({ initialEntries: ["/law/coverage"] }),
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/law/cases" }),
      createRoute({ getParentRoute: () => rootRoute, path: "/law/coverage" }),
    ]),
  });

const render = (node: ReactNode, locale = "en"): string =>
  renderToStaticMarkup(
    <RouterContextProvider router={testRouter()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale={locale} timeZone="UTC">
          {node}
        </FormattingProvider>
      </IntlProvider>
    </RouterContextProvider>,
  );

/**
 * The country switcher's Select renders a visually hidden form input clipped
 * with `clip-path:inset(50%)`; that style is not a share the page states, so
 * a check for a printed percentage reads the markup without it.
 */
const withoutHiddenInputClip = (markup: string): string =>
  markup.replaceAll("clip-path:inset(50%)", "");

test("new page + old server", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const requests: URL[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        requests.push(new URL(new Request(input).url));
        const manual = {
          ...NEVER_MEASURED,
          adapterKey: "cz-ns-sbirka",
          health: { state: "current", lastSyncAt: NEVER_MEASURED.lastSyncAt },
        };
        if (requests.at(-1)?.pathname.endsWith("/decisions/status")) {
          return Response.json({
            decisions: 10,
            updatedAt: manual.lastSyncAt,
            ingestionRun: { state: "running" },
            health: "current",
            latestSourceSyncAt: manual.lastSyncAt,
            sourcesBehind: 0,
            sources: [manual],
          });
        }
        return Response.json({
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              health: "current",
              sourcesBehind: 0,
              sources: [manual],
            },
          ],
        });
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    const coverage = await client.query(caseLawCoverageOptions());
    const status = await client.query(caseLawCorpusStatusOptions("CZE"));
    expect(requests.map((url) => url.searchParams.get("sourceHealth"))).toEqual(
      ["schedule", "schedule"],
    );
    expect(status).toMatchObject({
      health: "unknown",
      sources: [],
      latestSourceSyncAt: null,
    });
    const markup = render(<CaseLawCoveragePage coverage={coverage} />);
    expect(markup).toContain("Checked on request");
    expect(markup).not.toContain(
      `>${messages.caseLaw.coverage.healthCurrent}<`,
    );
    expect(markup).not.toContain("1 of 1");
  } finally {
    fetchSpy.mockRestore();
    client.clear();
  }
});

describe("the coverage page states what it counts", () => {
  test("the hero labels searchable decisions, the server week and current sources", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          totals: { ...COVERAGE.totals, addedLastWeek: 567 },
        }}
      />,
    );

    expect(markup).toContain("4,200,000");
    expect(markup).toContain("decisions across 1 jurisdiction");
    expect(markup).toContain("+567");
    expect(markup).toContain("2 of 3");
    expect(markup).toContain("Regularly updated sources checked recently");
    // Stored completeness counts stay separate from the searchable total.
    expect(markup).not.toContain("4,500,000");
    expect(markup).not.toContain("8,700,000");
  });

  test.each([null, { since: "2026-09-11T00:00:00.000Z", failedAttempts: 3 }])(
    "an on-request source keeps its date and failures outside the recent checks count (%j)",
    (failure) => {
      const lastSyncAt = "2026-09-05T00:00:00.000Z";
      const markup = render(
        <CaseLawCoveragePage
          coverage={{
            ...COVERAGE,
            countries: [
              {
                ...CZECHIA,
                health: "current",
                sourcesBehind: 0,
                sources: [
                  NEARLY_COMPLETE,
                  {
                    ...NEVER_MEASURED,
                    adapterKey: "cz-ns-sbirka",
                    lastSyncAt,
                    health: { state: "on-request", lastSyncAt, failure },
                  },
                ],
              },
            ],
          }}
        />,
      );

      expect(markup).toContain("1 of 1");
      expect(markup).toContain(
        messages.caseLaw.freshness.regularSourcesCurrent,
      );
      expect(markup).toContain("Checked on request");
      expect(markup.includes("bg-destructive")).toBe(failure !== null);
      expect(markup).toContain("Sep 5, 2026");
      expect(markup.includes("Updates failing since Sep 11, 2026")).toBe(
        failure !== null,
      );
    },
  );

  test("an on-request source alone has no recent checks tally or invented date", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              health: "unknown",
              latestSourceSyncAt: null,
              sourcesBehind: 0,
              sources: [
                {
                  ...NEVER_MEASURED,
                  lastSyncAt: null,
                  health: {
                    state: "on-request",
                    lastSyncAt: null,
                    failure: null,
                  },
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(markup).toContain("Checked on request");
    expect(markup).not.toContain(messages.caseLaw.coverage.lastSync);
    expect(markup).not.toContain(
      `>${messages.caseLaw.coverage.healthCurrent}<`,
    );
    expect(markup).not.toContain(messages.caseLaw.coverage.sourcesCurrent);
  });

  test("unknown hero totals render as unknown rather than zero", () => {
    const coverage = {
      ...COVERAGE,
      countries: [{ ...CZECHIA, sources: [NEARLY_COMPLETE] }],
    };
    const known = render(<CaseLawCoveragePage coverage={coverage} />);
    const unknown = render(
      <CaseLawCoveragePage
        coverage={{
          ...coverage,
          totals: { ...coverage.totals, searchable: null, addedLastWeek: null },
        }}
      />,
    );
    expect(known).not.toContain(">—<");
    expect(unknown.match(/>—</gu)).toHaveLength(2);
    expect(unknown).not.toContain(">0<");
  });

  test("a source counts its published court rows separately from stored completeness", () => {
    const markup = render(<CaseLawCoveragePage coverage={COVERAGE} />);

    expect(markup).toContain(">990<");
    expect(markup).toContain(">4,200<");
    expect(markup).toContain(">600<");
    expect(markup).toContain(messages.caseLaw.coverage.notCountedYet);
    // The sweep's date is the page's own, stated once at the top, not per row.
    expect(markup).not.toContain("Sep 17, 2026");
  });

  test("the legend names each country's count without a share", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          totals: { ...COVERAGE.totals, searchable: 3800 },
        }}
      />,
    );

    expect(markup).toContain("1,900");
    expect(withoutHiddenInputClip(markup)).not.toContain("50%");
  });

  test("the legend orders jurisdictions by volume with unique proportional bars", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [{ ...CZECHIA, country: "GBR", searchable: 950 }, CZECHIA],
        }}
      />,
    );
    const legend = markup.slice(markup.indexOf("<ul"), markup.indexOf("</ul>"));
    expect(legend.indexOf("--chart-1")).toBeGreaterThan(-1);
    expect(legend.indexOf("--chart-1")).toBeLessThan(
      legend.indexOf("--chart-8"),
    );
    expect(legend.match(/background-color:var\(--chart-\d\)/gu)).toHaveLength(
      2,
    );
    expect(legend).toContain("width:50%");
    expect(legend).toContain("width:100%");
  });

  test("the card header summarizes freshness and rows flag only exceptions", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [{ ...CZECHIA, health: "stalled" }],
        }}
      />,
    );

    expect(markup).toContain(messages.caseLaw.corpusStatus.newLast7Days);
    expect(markup).not.toContain(messages.caseLaw.coverage.healthStalled);
  });

  test("current sources are summarized once in the card header", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              health: "current",
              sourcesBehind: 0,
              sources: [NEARLY_COMPLETE],
            },
          ],
        }}
      />,
    );
    expect(markup.match(/Synced /gu)).toHaveLength(1);
    expect(markup).not.toContain("needs attention");
    expect(markup).not.toContain(
      `>${messages.caseLaw.coverage.healthCurrent}<`,
    );
  });

  test("a corpus 99.6 % of the way there prints 99, never 100", () => {
    const markup = render(<CaseLawCoveragePage coverage={COVERAGE} />);

    expect(markup).toContain('aria-valuetext="99%"');
    expect(markup).not.toContain(">99%<");
    expect(markup).not.toMatch(/>100%</u);
  });

  test("a count past the total never reads complete while reconciliation finds decisions missing", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              sources: [
                {
                  ...NEARLY_COMPLETE,
                  completeness: {
                    state: "unverified",
                    reasons: [{ type: "held-exceeds-published" }],
                    stored: 1040,
                    reported: 1000,
                    storedAsOf: "2026-09-17T00:00:00.000Z",
                    reportedAsOf: "2026-09-01T00:00:00.000Z",
                    reportedBy: "publisher",
                    publisherStatement: { type: "stated-total" },
                  },
                  knownGaps: {
                    type: "reconciled",
                    summary: { missing: 30, shortSlices: 1, unlistedSlices: 0 },
                    years: [
                      { year: 2013, type: "gaps", missing: 30, shortSlices: 1 },
                    ],
                  },
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(markup).toContain('aria-valuetext="97%"');
    expect(markup).not.toContain('aria-valuetext="100%"');
    // The verdict names why it is not stated complete.
    expect(markup).toContain(messages.caseLaw.coverage.notVerified);
    expect(markup).toContain(
      messages.caseLaw.coverage.reasonHeldExceedsPublished,
    );
  });

  test("matching totals draw no full bar while the publisher's listing shows a gap", () => {
    const page = (type: "known" | "unknown") =>
      render(
        <CaseLawCoveragePage
          coverage={{
            ...COVERAGE,
            countries: [
              {
                ...CZECHIA,
                sources: [
                  {
                    ...NEARLY_COMPLETE,
                    completeness: {
                      state: "complete",
                      stored: 1000,
                      reported: 1000,
                      storedAsOf: "2026-09-17T00:00:00.000Z",
                      reportedAsOf: "2026-09-15T00:00:00.000Z",
                      reportedBy: "publisher",
                      publisherStatement: { type: "stated-total" },
                    },
                    publisherCensus: {
                      ...NEARLY_COMPLETE.publisherCensus,
                      type,
                    },
                  },
                ],
              },
            ],
          }}
        />,
      );

    expect(page("unknown")).toContain('aria-valuetext="100%"');
    expect(page("known")).not.toContain('role="meter"');
    expect(page("known")).toContain("1,000 of 1,000");
  });

  test("a partial bar stays while the publisher's listing shows a gap", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              sources: [
                {
                  ...NEARLY_COMPLETE,
                  publisherCensus: {
                    ...NEARLY_COMPLETE.publisherCensus,
                    type: "known",
                  },
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(markup).toContain('aria-valuetext="99%"');
  });

  test("a country with no sync time leaves no empty line in its header", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              health: "current",
              latestSourceSyncAt: null,
              sourcesBehind: 0,
            },
          ],
        }}
      />,
    );

    expect(markup).not.toMatch(/<span[^>]*basis-full[^>]*><\/span>/u);
  });

  test("a measured source short of the total states how many are missing", () => {
    const markup = render(<CaseLawCoveragePage coverage={COVERAGE} />);

    expect(markup).toContain("4 decisions missing");
  });

  test("a match states both observation dates, and a dated reason states its day", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              sources: [
                {
                  ...NEARLY_COMPLETE,
                  completeness: {
                    state: "complete",
                    stored: 1000,
                    reported: 1000,
                    storedAsOf: "2026-09-17T00:00:00.000Z",
                    reportedAsOf: "2026-09-15T00:00:00.000Z",
                    reportedBy: "publisher",
                    publisherStatement: { type: "stated-total" },
                  },
                },
                {
                  ...NEARLY_COMPLETE,
                  adapterKey: "cz-us",
                  completeness: {
                    state: "unverified",
                    reasons: [
                      {
                        type: "published-count-unreadable",
                        since: "2026-09-10T00:00:00.000Z",
                      },
                    ],
                    stored: 990,
                    reported: 1000,
                    storedAsOf: "2026-09-17T00:00:00.000Z",
                    reportedAsOf: "2026-09-01T00:00:00.000Z",
                    reportedBy: "publisher",
                    publisherStatement: { type: "stated-total" },
                  },
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(markup).toContain(
      "Our count from Sep 17, 2026 matches the publisher’s total from Sep 15, 2026",
    );
    expect(markup).not.toContain(
      `>${messages.caseLaw.coverage.censusComplete}<`,
    );
    expect(markup).toContain(
      "The publisher’s total has not been readable since Sep 10, 2026",
    );
  });

  test("a source that is not up to date says so among its reasons", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              sources: [
                {
                  ...NEARLY_COMPLETE,
                  health: {
                    state: "failing",
                    since: "2026-09-15T00:00:00.000Z",
                    failedAttempts: 3,
                    lastSyncAt: "2026-09-18T00:00:00.000Z",
                  },
                  completeness: {
                    state: "unverified",
                    reasons: [{ type: "updates-not-current" }],
                    stored: 1000,
                    reported: 1000,
                    storedAsOf: "2026-09-17T00:00:00.000Z",
                    reportedAsOf: "2026-09-17T00:00:00.000Z",
                    reportedBy: "publisher",
                    publisherStatement: { type: "stated-total" },
                  },
                },
              ],
            },
          ],
        }}
      />,
    );
    expect(markup).toContain(messages.caseLaw.coverage.reasonUpdatesNotCurrent);
    expect(markup).not.toContain(
      `>${messages.caseLaw.coverage.censusComplete}<`,
    );
  });

  test("the country line states the API's headline, its newest sync first", () => {
    // The API's count disagrees with the rows on purpose: the line must not
    // recount them.
    setSystemTime(new Date(COVERAGE.generatedAt));
    try {
      const markup = render(
        <CaseLawCoveragePage
          coverage={{
            ...COVERAGE,
            countries: [
              {
                ...CZECHIA,
                health: "delayed",
                sourcesBehind: 2,
                sources: [NEARLY_COMPLETE],
              },
            ],
          }}
        />,
      );
      expect(markup).toContain("2 sources need attention");
      expect(markup.indexOf("Synced ")).toBeGreaterThan(-1);
      expect(markup.indexOf("Synced ")).toBeLessThan(
        markup.indexOf("2 sources need attention"),
      );
    } finally {
      setSystemTime();
    }
  });

  test("the page lists fixed and disabled sources but counts only regular checks", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              health: "current",
              sourcesBehind: 0,
              sources: [
                NEARLY_COMPLETE,
                {
                  ...NEARLY_COMPLETE,
                  adapterKey: "cz-us",
                  health: { state: "disabled" },
                },
                SNAPSHOT,
              ],
            },
          ],
        }}
      />,
    );
    expect(markup).not.toContain("needs attention");
    expect(markup).toContain(messages.caseLaw.coverage.healthDisabled);
    expect(markup).toContain(messages.caseLaw.coverage.healthSnapshot);
    expect(markup).toContain("Regularly updated sources checked recently");
    expect(markup).toContain("1 of 1");
  });

  test.each([
    {
      verdict: messages.caseLaw.coverage.notMeasuredYet,
      source: NEVER_MEASURED,
    },
    {
      verdict: messages.caseLaw.coverage.countsAgree,
      source: {
        ...NEARLY_COMPLETE,
        completeness: {
          state: "complete" as const,
          stored: 1000,
          reported: 1000,
          storedAsOf: "2026-09-12T12:00:00.000Z",
          reportedAsOf: "2026-09-12T12:00:00.000Z",
          reportedBy: "publisher" as const,
          publisherStatement: { type: "stated-total" as const },
        },
        publisherCensus: NEVER_MEASURED.publisherCensus,
      },
    },
  ])(
    "a late count shows beside '$verdict' and its date opens in the details",
    ({ verdict, source }) => {
      const markup = render(
        <CaseLawCoveragePage
          coverage={{
            ...COVERAGE,
            countries: [
              {
                ...CZECHIA,
                sources: [
                  {
                    ...source,
                    courts: [],
                    health: {
                      state: "current",
                      lastSyncAt: COVERAGE.generatedAt,
                      storedCount: "stale",
                    },
                    storedAsOf: "2026-09-12T12:00:00.000Z",
                  },
                ],
              },
            ],
          }}
        />,
      );
      const row = markup.slice(
        markup.lastIndexOf(verdict),
        markup.indexOf('hidden=""', markup.lastIndexOf(verdict)),
      );
      expect(row).toContain(messages.common.outOfDate);
      expect(markup).toContain("Our count dates from Sep 12, 2026");
    },
  );

  test("a source with no total yet still says since when its publisher cannot be read", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              sources: [
                {
                  ...NEARLY_COMPLETE,
                  completeness: {
                    state: "not-measured-yet",
                    reasons: [
                      {
                        type: "published-count-unreadable",
                        since: "2026-09-12T00:00:00.000Z",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(markup).toContain(messages.caseLaw.coverage.notMeasuredYet);
    expect(markup).toContain(
      "The publisher’s total has not been readable since Sep 12, 2026",
    );
  });

  test("a failing source and stopped ingestion are stated with their days", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          ingestionRun: {
            state: "not-running",
            lastEventAt: "2026-09-15T06:00:00.000Z",
          },
          countries: [
            {
              ...CZECHIA,
              sources: [
                {
                  ...NEARLY_COMPLETE,
                  health: {
                    state: "failing",
                    since: "2026-09-12T06:00:00.000Z",
                    failedAttempts: 4,
                    lastSyncAt: "2026-09-11T06:00:00.000Z",
                  },
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(markup).toContain("Updates failing since Sep 12, 2026");
    expect(markup).toContain(
      "Scheduled updates have not run since Sep 15, 2026.",
    );
  });

  test("a source nobody has measured is stated, not folded into the ratio", () => {
    const markup = render(<CaseLawCoveragePage coverage={COVERAGE} />);

    expect(markup).toContain(messages.caseLaw.coverage.notMeasuredYet);
  });

  test("a source nobody has counted is stated, and adds no zero to the ratio", () => {
    const markup = render(<CaseLawCoveragePage coverage={COVERAGE} />);

    expect(markup).toContain(messages.caseLaw.coverage.notCountedYet);
    // The ratio is still the one measured source's 996/1000; a source with no
    // count of its own would drag it to 50 % if it were folded in as a zero.
    expect(markup).toContain('aria-valuetext="99%"');
    expect(markup).not.toContain(">99%<");
    expect(withoutHiddenInputClip(markup)).not.toContain("50%");
  });

  test("source rows omit decision years, pending texts and gap details", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              sources: [
                {
                  ...NEARLY_COMPLETE,
                  decisionYearFrom: 1958,
                  decisionYearTo: 2011,
                  pendingTextCount: 1234,
                  knownGaps: {
                    type: "reconciled",
                    summary: { missing: 11, shortSlices: 1, unlistedSlices: 0 },
                    years: [
                      { year: 1969, type: "gaps", missing: 11, shortSlices: 1 },
                    ],
                  },
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(markup).not.toContain("1958–2011");
    expect(markup).not.toContain("1,234");
    expect(markup).not.toContain("Decision years:");
    expect(markup).not.toContain("Pending texts:");
    expect(markup).not.toContain("Known gaps:");
  });

  test("freshness is a word, with the dot only beside it", () => {
    const markup = render(<CaseLawCoveragePage coverage={COVERAGE} />);

    expect(markup).toContain(messages.caseLaw.coverage.healthDelayed);
    expect(markup).not.toContain(
      `>${messages.caseLaw.coverage.healthCurrent}<`,
    );
    expect(markup).toContain("1 source needs attention");
  });

  // A fixed release's currency is the day it was taken, stated in the
  // reader's locale beside the status, never a recent run.
  test("a snapshot source states its status with the day it was taken", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [
            {
              ...CZECHIA,
              health: "snapshot",
              latestSourceSyncAt: null,
              sourcesBehind: 0,
              sources: [SNAPSHOT],
            },
          ],
        }}
      />,
    );

    expect(markup).toContain(messages.caseLaw.coverage.healthSnapshot);
    expect(markup).not.toContain("source needs attention");
    expect(markup).not.toContain("Synced ");
    expect(markup).toContain('dateTime="2025-03-06"');
    expect(markup).toContain("Mar 6, 2025");
    // A live source states no such day.
    expect(render(<CaseLawCoveragePage coverage={COVERAGE} />)).not.toContain(
      "<time",
    );
  });

  test("each country is a section a link from elsewhere can land on", () => {
    const markup = render(<CaseLawCoveragePage coverage={COVERAGE} />);

    // The badge beside the search box links here by this fragment.
    for (const { country } of COVERAGE.countries) {
      expect(markup).toContain(`id="${caseLawCoverageAnchor(country)}"`);
    }
  });

  test("completeness has a keyboard reachable column-header explanation", async () => {
    GlobalRegistrator.register();
    const { document: testDocument } = globalThis;
    try {
      // safe-html: React renderToStaticMarkup escapes the coverage fixture values.
      testDocument.body.innerHTML = render(
        <CaseLawCoveragePage coverage={COVERAGE} />,
      );

      const name = messages.caseLaw.coverage.completeness;
      const headers = getAllByRole(testDocument.body, "columnheader", { name });
      expect(headers.length).toBeGreaterThan(0);
      for (const header of headers) {
        const help = getByRole(header, "button", { name });
        // A native button: it takes focus, and Enter and Space open its card.
        expect(help.tagName).toBe("BUTTON");
        expect(help.tabIndex).toBe(0);
        expect(help.getAttribute("aria-haspopup")).toBe("dialog");
        expect(help.getAttribute("aria-expanded")).toBe("false");
      }
    } finally {
      await unregisterDomEnvironment();
    }
  });

  test("a country still in preparation is reported, not hidden", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{ ...COVERAGE, countries: [IN_PREPARATION] }}
      />,
    );

    expect(markup).toContain(messages.caseLaw.coverage.inPreparation);
    // No measurable ratio, and no zero standing in for one: the source says
    // it was never measured. Matched as a figure, not a substring: a column
    // width like "40%" is not a ratio.
    expect(markup).not.toContain('aria-valuenow="0"');
    expect(markup).toContain(messages.caseLaw.coverage.notMeasuredYet);
    // No index to break down by court.
    expect(markup).not.toContain(messages.caseLaw.coverage.courtsHeading);
  });

  test("a week the endpoint could not read prints as none, never as zero", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          totals: { ...COVERAGE.totals, addedLastWeek: null },
          countries: [
            {
              ...CZECHIA,
              addedLastWeek: null,
              sources: [{ ...NEARLY_COMPLETE, addedLastWeek: null }],
            },
          ],
        }}
      />,
    );

    expect(markup).not.toContain("+12");
    expect(markup).not.toContain(">+0<");
  });

  test("each country has one source table with collapsed court rows that include every court", () => {
    const source = {
      ...NEARLY_COMPLETE,
      publishedDecisions: 1000,
      courts: [
        { court: "Nejvyšší soud", decisions: 500 },
        { court: "Okresní soud v Benešově", decisions: 20 },
        { court: null, decisions: 480 },
      ],
    };
    const markup = render(
      <CaseLawCoveragePage
        coverage={{
          ...COVERAGE,
          countries: [{ ...CZECHIA, sources: [source] }],
        }}
      />,
    );

    expect(markup.match(/<table[ >]/gu)).toHaveLength(1);
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain("aria-controls=");
    expect(markup).toMatch(/<tbody[^>]*hidden=""/u);
    expect(markup).toContain("Okresní soud v Benešově");
    expect(markup).toContain("Other courts");
    expect(markup).toContain(">480<");
    expect(markup).not.toContain(messages.caseLaw.coverage.courtsHeading);
  });

  test("source toggles have distinct accessible names containing their source names", async () => {
    GlobalRegistrator.register();
    const { document: testDocument } = globalThis;
    try {
      // safe-html: React renderToStaticMarkup escapes the coverage fixture values.
      testDocument.body.innerHTML = render(
        <CaseLawCoveragePage coverage={COVERAGE} />,
      );

      const first = getByRole(testDocument.body, "button", {
        name: `${messages.common.details} ${NEARLY_COMPLETE.name}`,
      });
      const second = getByRole(testDocument.body, "button", {
        name: `${messages.common.details} ${NEVER_MEASURED.name}`,
      });
      expect(first).not.toBe(second);
    } finally {
      await unregisterDomEnvironment();
    }
  });

  test("an unavailable country court breakdown leaves no separate section", () => {
    const markup = render(
      <CaseLawCoveragePage
        coverage={{ ...COVERAGE, countries: [{ ...CZECHIA, courts: null }] }}
      />,
    );
    expect(markup).not.toContain(messages.caseLaw.coverage.courtsHeading);
    expect(markup).not.toContain("court=");
  });

  test("relative times follow the formatting locale, not the message language", () => {
    // Pinned to when the figures were generated, so the sync instant stays
    // weeks old rather than drifting into "last month".
    setSystemTime(new Date(COVERAGE.generatedAt));
    try {
      const english = render(<CaseLawCoveragePage coverage={COVERAGE} />);
      const czech = render(<CaseLawCoveragePage coverage={COVERAGE} />, "cs");

      // The same sync instant, formatted twice: once per locale. Were the
      // string read from the store instead of the context, both renders
      // would agree.
      expect(english).toContain("ago");
      expect(czech).not.toContain("ago");
    } finally {
      setSystemTime();
    }
  });

  test("figures the endpoint cannot state read as an empty page, not as zeros", () => {
    const markup = render(
      <CaseLawCoveragePage coverage={{ message: "Coverage is unavailable" }} />,
    );

    expect(markup).toContain(messages.caseLaw.coverage.unavailable);
    // Degrading to zeros would publish a corpus nobody measured.
    expect(markup).not.toContain("4,200,000");
    expect(markup).not.toContain("<table");
  });
});
