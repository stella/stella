import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type {
  DecisionCitation,
  DecisionCitationSummary,
} from "@/features/case-law/citation-treatment";
import type { CitationDirection } from "@/features/case-law/queries/citations";
import { keysOf } from "@/lib/arrays";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { DecisionCitationBox } = await import("./decision-citation-box");
const { decisionCitationSummaryOptions, decisionCitationsInfiniteOptions } =
  await import("@/features/case-law/queries/citations");
const { decisionProvisionsInfiniteOptions } =
  await import("@/features/case-law/queries/provisions");
const messages = (await import("@/i18n/langs/en.json")).default;
const decisionId = toSafeId<"caseLawDecision">(
  "00000000-0000-4000-8000-000000000001",
);
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});

afterAll(async () => {
  // The expanded box mounts ProvisionsCited, whose scheduled render work must
  // run before the DOM globals go away.
  await unregisterDomEnvironment();
});

const summary = {
  incoming: {
    mixed: 0,
    negative: 1,
    neutral: 0,
    positive: 2,
    supportive: 0,
    unclassified: 0,
  },
  outgoing: {
    mixed: 0,
    negative: 0,
    neutral: 4,
    positive: 0,
    supportive: 0,
    unclassified: 0,
  },
  precision: { status: "exact" },
  incomingTracking: "partly_tracked",
  outgoingTracking: "partly_tracked",
  incomingByYear: [
    {
      year: 2024,
      mixed: 0,
      negative: 1,
      neutral: 0,
      positive: 2,
      supportive: 0,
      unclassified: 0,
    },
  ],
} satisfies DecisionCitationSummary;

const makeCitation = (
  index: number,
  treatment: DecisionCitation["treatment"],
  resolved = true,
): DecisionCitation => ({
  id: toSafeId<"caseLawCitation">(
    `00000000-0000-4000-8000-0000000002${String(index).padStart(2, "0")}`,
  ),
  treatment,
  doctrine: null,
  extractionWarnings: [],
  evidenceIncompleteReason: "missing_evidence",
  polarityEvidence: null,
  citedPart: null,
  citationText: resolved
    ? `I. ÚS ${1400 + index}/26`
    : `Unresolved ${index}/26`,
  sectionIndex: 0,
  textIncompleteReason: null,
  textWithheldReason: null,
  decision: resolved
    ? {
        id: toSafeId<"caseLawDecision">(
          `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
        ),
        caseNumber: `I. ÚS ${1400 + index}/26`,
        caseNumberType: "case-number",
        country: "CZE",
        court: "Ústavní soud",
        courtAbbreviation: "ÚS",
        sourceUrl: null,
        decisionDate: "2026-10-21",
        decisionType: "nález",
        ecli: null,
        language: "cs",
        languageAlternates: [],
        slug: `decision-${index}`,
        citationAuthority: 0,
      }
    : null,
});

const mount = (
  incomingItems: DecisionCitation[] = [],
  outgoingItems: DecisionCitation[] = [],
  citationSummary: DecisionCitationSummary = summary,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  clients.push(client);
  client.setQueryData(
    decisionCitationSummaryOptions(decisionId).queryKey,
    citationSummary,
  );
  const itemsByDirection = {
    incoming: incomingItems,
    outgoing: outgoingItems,
  } satisfies Record<CitationDirection, DecisionCitation[]>;
  for (const direction of keysOf(itemsByDirection)) {
    const options = decisionCitationsInfiniteOptions(decisionId, direction);
    client.setQueryData(options.queryKey, {
      pageParams: [null],
      pages: [
        {
          items: itemsByDirection[direction],
          nextCursor: null,
          limit: 20,
          tracking: "partly_tracked",
          linkedOnlyByEcli: [],
          doctrineAvailability: "unavailable",
        },
      ],
    });
  }
  const provisions = decisionProvisionsInfiniteOptions(decisionId);
  client.setQueryData(provisions.queryKey, {
    pageParams: [null],
    pages: [
      {
        items: [
          {
            anchor: "s265b",
            confidence: 0.9,
            jurisdiction: "CZE",
            letter: null,
            openEnded: false,
            point: null,
            section: 265,
            sectionSuffix: "b",
            sentence: null,
            sentenceText: "The court applies the provision.",
            spanEnd: 40,
            spanStart: 0,
            subsection: "1",
            unit: "section",
            workCollection: "Sb.",
            workEli: null,
            workIdentifier: "141/1961",
            workNumber: 141,
            workSource: "number",
            workYear: 1961,
            versionValidFrom: null,
            versionBasis: { type: "inferred", kind: "decision_date" },
            inferredVersionCandidate: {
              type: "inferred",
              kind: "decision_date",
              versionValidFrom: null,
            },
            previewKey: null,
            spanRole: null,
            printPieceId: null,
            printStart: null,
            printEnd: null,
            printText: null,
            namePieceId: null,
            nameStart: null,
            nameEnd: null,
            nameText: null,
            selection: null,
            printedWorkIdentifier: null,
            targetDocumentId: null,
            targetStatus: null,
          },
        ],
        limit: 50,
        nextCursor: null,
        previews: [],
        status: { type: "legacy" },
        generation: "0",
        publishedProjectionDigest: null,
        capability: { type: "supported", languages: ["cs"] },
        pendingSince: null,
      },
    ],
  });
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <WebReaderPresentationProvider>
            <DecisionCitationBox
              decision={{
                caseNumber: "1 C 1/2020",
                caseNumberType: "case-number",
                country: "CZE",
                court: "Nejvyšší soud",
                courtAbbreviation: "NS",
                sourceUrl: null,
                decisionDate: "2020-01-01",
                decisionType: null,
                ecli: null,
                id: decisionId,
                language: "en",
                languageAlternates: [],
                slug: "decision",
              }}
              decisionDate="2020-01-01"
              decisionId={decisionId}
            />
          </WebReaderPresentationProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { client, view };
};

test("renders segmented count tabs with hairline divider and no collapse toggle or unlabelled dot legend", async () => {
  const { view } = mount();

  await waitFor(() => {
    expect(screen.getByRole("tab", { name: "Cited by 3" })).toBeTruthy();
  });
  expect(screen.getByRole("tab", { name: "Cites 4" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Provisions cited 1" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Citations/u })).toBeNull();
  expect(screen.queryByRole("img", { name: "Negative" })).toBeNull();
  const section = view.container.querySelector("section");
  expect(section?.className).toContain("border-b");
  expect(section?.className).not.toContain("rounded-lg");
});

test("selecting each tab reveals its flat list without duplicate headings and clicking active tab collapses it", async () => {
  mount([
    makeCitation(1, "negative"),
    makeCitation(2, "positive"),
    makeCitation(3, "positive", false),
  ]);

  const citedByTab = await screen.findByRole("tab", { name: "Cited by 3" });
  fireEvent.click(citedByTab);

  await waitFor(() => {
    expect(screen.getByText("Negative · 1")).toBeTruthy();
    expect(screen.getByText("Endorsed · 2")).toBeTruthy();
  });
  expect(
    screen.queryByRole("heading", { name: messages.caseLaw.viewer.citedBy }),
  ).toBeNull();

  // Fixed two-line row: court badge + docket + date on line 1, court · decisionType on line 2, no landmark icon.
  const links = screen.getAllByRole("link");
  expect(links).toHaveLength(2);
  const firstRow = links[0];
  expect(firstRow?.className).toContain("grid-cols-[auto_minmax(0,1fr)_auto]");
  expect(firstRow?.querySelectorAll('[data-slot="court-badge"]')).toHaveLength(
    1,
  );
  expect(firstRow?.querySelector("svg")).toBeNull();
  expect(firstRow?.textContent).toContain("I. ÚS 1401/26");
  expect(firstRow?.textContent).toContain("Ústavní soud · nález");
  expect(firstRow?.textContent).not.toContain("(nález, 2026)");

  // Unresolved citation renders muted text without a link.
  expect(screen.getByText("Unresolved 3/26")).toBeTruthy();

  // Switching to Provisions tab shows provisions without redundant h3 heading.
  fireEvent.click(screen.getByRole("tab", { name: "Provisions cited 1" }));
  await waitFor(() => {
    expect(screen.getByText(/§ 265b/u)).toBeTruthy();
  });
  expect(
    screen.queryByRole("heading", {
      name: messages.caseLaw.viewer.provisionsCited,
    }),
  ).toBeNull();

  // Clicking the active tab collapses the panel.
  fireEvent.click(screen.getByRole("tab", { name: "Provisions cited 1" }));
  await waitFor(() => {
    expect(screen.queryByText(/§ 265b/u) === null).toBe(true);
  });
});

test("collapses treatment groups with more than 5 rows behind a localized show more button", async () => {
  const manyPositive = Array.from({ length: 7 }, (_, idx) =>
    makeCitation(idx + 1, "positive"),
  );
  mount(manyPositive);

  fireEvent.click(await screen.findByRole("tab", { name: "Cited by 3" }));

  await waitFor(() => {
    expect(screen.queryByText("Endorsed · 7") !== null).toBe(true);
    expect(screen.getAllByRole("link").length).toBe(5);
  });

  const showMore = screen.getByRole("button", { name: "Show 2 more" });
  fireEvent.click(showMore);

  await waitFor(() => {
    expect(screen.getAllByRole("link").length).toBe(7);
    expect(screen.queryByRole("button", { name: "Show 2 more" }) === null).toBe(
      true,
    );
  });
});

test("all citation tabs retain their labels without a zero or note", async () => {
  const none = {
    mixed: 0,
    negative: 0,
    neutral: 0,
    positive: 0,
    supportive: 0,
    unclassified: 0,
  };
  const { client } = mount([], [], {
    ...summary,
    incoming: none,
    incomingByYear: [],
    outgoing: none,
  });

  const options = decisionProvisionsInfiniteOptions(decisionId);
  client.setQueryData(
    options.queryKey,
    (data) =>
      data && {
        ...data,
        pages: data.pages.map((page) => ({ ...page, items: [] })),
      },
  );
  expect(
    await screen.findByRole("tab", {
      name: messages.caseLaw.viewer.provisionsCited,
    }),
  ).toBeTruthy();
  expect(
    await screen.findByRole("tab", { name: messages.caseLaw.viewer.citedBy }),
  ).toBeTruthy();
  expect(
    screen.getByRole("tab", { name: messages.caseLaw.viewer.cites }),
  ).toBeTruthy();
});
