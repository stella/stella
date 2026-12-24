import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { locateAbbreviatedProvisionCitations } from "@stll/decision-reader/fallback-legal-anchors";
import type { Block } from "@stll/legal-ast/document-ast";
import { PROVISION_CITATION_GRAMMARS } from "@stll/legal-atlas/provision-citation-grammars";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  listedStatuteVersion,
  resolvedCitedWork,
} from "@/features/case-law/queries/cited-statute.fixture";
import { toSafeId } from "@/lib/safe-id";

import { provision } from "./provisions-cited.fixture";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { cleanup, renderHook, waitFor } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { decisionProvisionsForLinkingOptions, statutesResolveOptions } =
  await import("@/features/case-law/queries/provisions");
const { statuteVersionsOptions } =
  await import("@/features/statutes/queries/statutes");
const { useDecisionProvisionAnchors } =
  await import("./use-decision-provision-anchors");
const { AnalyticsProvider } =
  await import("@/lib/analytics/analytics-provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const messages = (await import("@/i18n/langs/en.json")).default;
const originalFetch = globalThis.fetch;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

test("legacy EU decision fallback never requests hosted statute text", async () => {
  const text = "Article 6(1)(a) of Regulation (EU) 2016/679 applies.";
  const blocks = [
    {
      id: "eu",
      anchorId: "eu",
      type: "paragraph",
      plainText: text,
      inlines: [{ type: "text", text }],
    },
  ] as const satisfies readonly Block[];
  // The fixture must reach the publisher grammar that previously entered the hosted resolver.
  expect(
    locateAbbreviatedProvisionCitations(blocks, PROVISION_CITATION_GRAMMARS.EU),
  ).toHaveLength(1);
  const decisionId = toSafeId<"caseLawDecision">(
    "00000000-0000-4000-8000-000000000004",
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const options = decisionProvisionsForLinkingOptions(decisionId);
  client.setQueryData(options.queryKey, {
    items: [],
    nextCursor: null,
    previews: [],
    status: { type: "legacy" },
    generation: "0",
  } satisfies Awaited<ReturnType<NonNullable<typeof options.queryFn>>>);
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      requests.push(input instanceof Request ? input.url : String(input));
      return Response.json({ items: [] });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { result } = renderHook(
    () =>
      useDecisionProvisionAnchors({
        blocks,
        country: "EU",
        decisionDate: "2024-01-01",
        court: "Court of Justice",
        caseNumber: "C-1/24",
        decisionId,
        surface: "full-reader",
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            {children}
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(result.current).toEqual({ anchors: [], externalAnchors: [] });
  expect(requests).toEqual([]);
});

test("invalid EU identities omit external anchors and report a placement defect", async () => {
  const decisionId = toSafeId<"caseLawDecision">(
    "00000000-0000-4000-8000-000000000004",
  );
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  clients.push(client);
  const options = decisionProvisionsForLinkingOptions(decisionId);
  client.setQueryData(options.queryKey, {
    items: ["32016R0000", "39999R0679"].map((workIdentifier, index) =>
      provision({
        jurisdiction: "EU",
        workCollection: "EU",
        workIdentifier,
        workEli: null,
        anchor: "art_6",
        unit: "article",
        section: 6,
        sectionSuffix: null,
        spanStart: index,
      }),
    ),
    nextCursor: null,
    previews: [],
    status: { type: "legacy" },
    generation: "0",
  } satisfies Awaited<ReturnType<NonNullable<typeof options.queryFn>>>);
  const gaps: Parameters<
    typeof noopAnalytics.captureProvisionPlacementGaps
  >[0][] = [];
  const analytics = {
    ...noopAnalytics,
    captureProvisionPlacementGaps: (
      gap: Parameters<typeof noopAnalytics.captureProvisionPlacementGaps>[0],
    ) => {
      gaps.push(gap);
    },
  };
  const { result } = renderHook(
    () =>
      useDecisionProvisionAnchors({
        blocks: [],
        country: "EU",
        decisionDate: "2024-01-01",
        court: "Court of Justice",
        caseNumber: "C-1/24",
        decisionId,
        surface: "full-reader",
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <AnalyticsProvider value={{ analytics }}>
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              {children}
            </IntlProvider>
          </QueryClientProvider>
        </AnalyticsProvider>
      ),
    },
  );
  await waitFor(() =>
    expect(gaps).toEqual([
      {
        count: 2,
        kind: "defect",
        reason: "work-identity-invalid",
        surface: "full-reader",
      },
    ]),
  );
  expect(result.current).toEqual({ anchors: [], externalAnchors: [] });
});

test("a provision of an ended act is read on the act's last day in force", async () => {
  const text = "Soud návrh odmítl podle § 46 s. ř. s.";
  const blocks = [
    {
      id: "p1",
      anchorId: "p1",
      type: "paragraph",
      plainText: text,
      inlines: [{ type: "text", text }],
    },
  ] as const satisfies readonly Block[];
  // The window is synthetic: the text reader links few abbreviations.
  const [abbreviated] = locateAbbreviatedProvisionCitations(
    blocks,
    PROVISION_CITATION_GRAMMARS.CZE,
  );
  if (abbreviated === undefined) {
    throw new Error("Expected the abbreviated citation to be located");
  }
  const work = {
    asOf: "2017-04-07",
    country: "CZE",
    eli: abbreviated.abbreviation.eli,
  };
  const last = {
    id: toSafeId<"legislationDocument">("00000000-0000-4000-8000-000000000005"),
    language: "cs",
    slug: "150-2002-sb",
    title: "Ended test act",
    versionValidFrom: "2013-07-01",
    versionValidTo: "2014-01-01",
  };
  const decisionId = toSafeId<"caseLawDecision">(
    "00000000-0000-4000-8000-000000000004",
  );
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  clients.push(client);
  const options = decisionProvisionsForLinkingOptions(decisionId);
  client.setQueryData(options.queryKey, {
    items: [
      provision({
        anchor: "s60",
        section: 60,
        sectionSuffix: null,
        workEli: work.eli,
        workIdentifier: "150/2002",
        workNumber: 150,
        workYear: 2002,
      }),
    ],
    nextCursor: null,
    previews: [],
    status: { type: "legacy" },
    generation: "0",
  } satisfies Awaited<ReturnType<NonNullable<typeof options.queryFn>>>);
  client.setQueryData(statutesResolveOptions([work]).queryKey, [
    resolvedCitedWork(work, last),
  ]);
  client.setQueryData(statuteVersionsOptions(last.id).queryKey, [
    listedStatuteVersion({ ...last, country: work.country, eli: work.eli }),
  ]);
  const { result } = renderHook(
    () =>
      useDecisionProvisionAnchors({
        blocks,
        country: work.country,
        decisionDate: work.asOf,
        court: "Nejvyšší soud",
        caseNumber: "1 Cdo 1/2017",
        decisionId,
        surface: "full-reader",
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            {children}
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );
  // The stored reference and the one located in the text take the same day.
  await waitFor(() =>
    expect(
      result.current.anchors.map(({ target: { payload } }) => ({
        anchor: payload.highlightAnchorId,
        documentId: payload.documentId,
        wording: payload.wording,
      })),
    ).toEqual(
      ["s60", abbreviated.anchor].map((anchor) => ({
        anchor,
        documentId: last.id,
        wording: { type: "on_day", day: "2013-12-31" },
      })),
    ),
  );
});
