import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  listedStatuteVersion,
  resolvedCitedWork,
} from "@/features/case-law/queries/cited-statute.fixture";
import { toSafeId } from "@/lib/safe-id";
import type { provisionPreviewOptions } from "@/lib/statutes/provision-preview";

import { provision } from "./provisions-cited.fixture";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  RouterContextProvider,
  createRouter,
  createRootRoute,
  createMemoryHistory,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ProvisionsCited } = await import("./provisions-cited");
const { decisionProvisionsInfiniteOptions, statutesResolveOptions } =
  await import("@/features/case-law/queries/provisions");
const { statuteVersionsOptions } =
  await import("@/features/statutes/queries/statutes");
const messages = (await import("@/i18n/langs/en.json")).default;
const decisionId = toSafeId<"caseLawDecision">(
  "00000000-0000-4000-8000-000000000002",
);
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
afterAll(async () => {
  await unregisterDomEnvironment();
});

type ProvisionsPage = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof decisionProvisionsInfiniteOptions>["queryFn"]>
  >
>;
type ResolvedWorks = Awaited<
  ReturnType<NonNullable<ReturnType<typeof statutesResolveOptions>["queryFn"]>>
>;
const workEli = "/eli/cz/sb/1964/40";
const title = "40/1964 Sb., Občanský zákoník";
const civilProvision = (overrides: Parameters<typeof provision>[0]) =>
  provision({
    anchor: "s1",
    section: 1,
    sectionSuffix: null,
    subsection: null,
    workEli: null,
    workIdentifier: "40/1964",
    workNumber: 40,
    workYear: 1964,
    sentenceText: "The decision applies section 1 of the Civil Code.",
    ...overrides,
  });
const mount = (
  items: ReturnType<typeof provision>[],
  resolveTitle = false,
  versionValidTo: string | null = null,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  clients.push(client);
  const page = {
    items,
    limit: 50,
    nextCursor: null,
    previews: [],
    status: { type: "legacy" },
    generation: "0",
    publishedProjectionDigest: null,
    capability: { type: "supported", languages: ["cs"] },
    pendingSince: null,
  } satisfies ProvisionsPage;
  client.setQueryData(decisionProvisionsInfiniteOptions(decisionId).queryKey, {
    pageParams: [null],
    pages: [page],
  });
  if (resolveTitle) {
    const work = { asOf: "2024-01-01", country: "CZE", eli: workEli };
    const version = {
      id: toSafeId<"legislationDocument">(
        "00000000-0000-4000-8000-000000000003",
      ),
      language: "cs",
      slug: "40-1964-sb",
      title,
      versionValidFrom: "1964-01-01",
      versionValidTo,
    };
    const resolved = [resolvedCitedWork(work, version)] satisfies ResolvedWorks;
    client.setQueryData(statutesResolveOptions([work]).queryKey, resolved);
    client.setQueryData(statuteVersionsOptions(version.id).queryKey, [
      listedStatuteVersion({
        ...version,
        country: work.country,
        eli: work.eli,
      }),
    ]);
  }
  const appRouter = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/law"] }),
    isServer: false,
  });
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <WebReaderPresentationProvider>
            <RouterContextProvider router={appRouter}>
              <TooltipProvider>
                <ProvisionsCited
                  decisionDate="2024-01-01"
                  decisionId={decisionId}
                  expanded
                  isHydrated
                />
              </TooltipProvider>
            </RouterContextProvider>
          </WebReaderPresentationProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { ...ui, client };
};

test("an inferred act shows its basis once and preserves repeated citation counts", () => {
  const { container } = mount(
    [
      civilProvision({ workEli }),
      civilProvision({ workEli, spanStart: 100, spanEnd: 160 }),
      civilProvision({
        workEli,
        anchor: "s2",
        section: 2,
        spanStart: 200,
        spanEnd: 260,
      }),
    ],
    true,
  );
  const actName = /40\/1964 Sb\., Občanský zákoník/u;
  expect(screen.getAllByRole("button", { name: actName })).toHaveLength(1);
  expect(
    screen.getAllByRole("button", { name: "Decision date · inferred" }),
  ).toHaveLength(1);
  expect(
    container.querySelectorAll('[data-version-basis="group"]'),
  ).toHaveLength(1);
  expect(
    container.querySelectorAll('[data-version-basis="exception"]'),
  ).toHaveLength(0);
  expect(screen.getByText("2×")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: actName }).getAttribute("aria-expanded"),
  ).toBe("true");
});

test("a stated date marks only the exceptional provision in an inferred act", () => {
  const { container } = mount([
    civilProvision({}),
    civilProvision({ anchor: "s2", section: 2, spanStart: 100 }),
    civilProvision({
      anchor: "s3",
      section: 3,
      spanStart: 200,
      versionBasis: {
        type: "stated_date",
        date: "2001-01-01",
        relation: "on",
        expression: null,
        evidence: { kind: "stated_date", start: 0, end: 42 },
      },
    }),
  ]);
  expect(screen.getAllByText("Decision date · inferred")).toHaveLength(1);
  expect(
    container.querySelectorAll('[data-version-basis="exception"]'),
  ).toHaveLength(1);
  expect(screen.getByRole("button", { name: /§ 3/u }).textContent).toContain(
    "Stated: Jan 1, 2001",
  );
  expect(
    screen.getByRole("button", { name: /§ 1/u }).textContent,
  ).not.toContain("inferred");
  expect(
    screen.getByRole("button", { name: /§ 2/u }).textContent,
  ).not.toContain("inferred");
});

test("an act with one stated version shows the date only in its header", () => {
  const versionBasis = {
    type: "stated_date",
    date: "2001-01-01",
    relation: "on",
    expression: null,
    evidence: { kind: "stated_date", start: 0, end: 42 },
  } as const satisfies ReturnType<typeof provision>["versionBasis"];
  const { container } = mount([
    civilProvision({ versionBasis }),
    civilProvision({ anchor: "s2", section: 2, spanStart: 100, versionBasis }),
  ]);
  expect(screen.getAllByText("Stated: Jan 1, 2001")).toHaveLength(1);
  expect(
    container.querySelector('[data-version-basis="group"]')?.textContent,
  ).toBe("Stated: Jan 1, 2001");
  expect(
    container.querySelectorAll('[data-version-basis="exception"]'),
  ).toHaveLength(0);
  expect(screen.getByRole("button", { name: "§ 1" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "§ 2" })).toBeTruthy();
});

test("an act exposes a native keyboard button that collapses and reopens its references", async () => {
  mount([civilProvision({})]);
  const trigger = screen.getByRole("button", { name: "40/1964 Sb." });
  trigger.focus();
  expect(trigger.getAttribute("type")).toBe("button");
  expect(trigger.ownerDocument.activeElement).toBe(trigger);
  // HappyDOM does not synthesize native button activation from a key event.
  fireEvent.click(trigger, { detail: 0 });
  await waitFor(() =>
    expect(trigger.getAttribute("aria-expanded")).toBe("false"),
  );
  expect(screen.queryByRole("button", { name: /§ 1/u })).toBeNull();
  fireEvent.click(trigger, { detail: 0 });
  await waitFor(() =>
    expect(trigger.getAttribute("aria-expanded")).toBe("true"),
  );
  expect(screen.getByRole("button", { name: /§ 1/u })).toBeTruthy();
});

test("a new work on the next page opens while a user-collapsed work stays closed", async () => {
  const { client } = mount([civilProvision({})]);
  const first = screen.getByRole("button", { name: "40/1964 Sb." });
  expect(first.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(first);
  await waitFor(() =>
    expect(first.getAttribute("aria-expanded")).toBe("false"),
  );

  await act(async () => {
    client.setQueryData(
      decisionProvisionsInfiniteOptions(decisionId).queryKey,
      (data) => {
        const page = data?.pages.at(0);
        if (data === undefined || page === undefined) {
          throw new Error("Expected the mounted provisions page");
        }
        return {
          pageParams: [null, "page-2"],
          pages: [
            { ...page, nextCursor: "page-2" },
            {
              ...page,
              items: [provision({ workEli: null })],
              nextCursor: null,
            },
          ],
        };
      },
    );
  });

  const second = await screen.findByRole("button", { name: "141/1961 Sb." });
  await waitFor(() =>
    expect(second.getAttribute("aria-expanded")).toBe("true"),
  );
  expect(first.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("button", { name: /§ 265b/u })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "§ 1" })).toBeNull();

  fireEvent.click(first);
  await waitFor(() => expect(first.getAttribute("aria-expanded")).toBe("true"));
  expect(second.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("button", { name: "§ 1" })).toBeTruthy();
});

test("a focused provision reveals its full version basis and decision passage", async () => {
  mount([civilProvision({})]);
  const chip = screen.getByRole("button", { name: /§ 1/u });
  chip.focus();
  await waitFor(() => {
    expect(
      screen.getByText(messages.caseLaw.viewer.versionAtDecisionDateInferred),
    ).toBeTruthy();
    expect(
      screen.getByText(messages.caseLaw.viewer.citedDecisionPassage),
    ).toBeTruthy();
    expect(
      screen.getByText("The decision applies section 1 of the Civil Code."),
    ).toBeTruthy();
  });
});

test("a resolved provision fetches wording on focus and retries into a valid statute link", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests += 1;
      if (requests === 1) {
        throw new Error("temporary preview failure");
      }
      const preview = {
        country: "CZE",
        url: "https://example.test/law/cze/statutes/40-1964-sb#s1",
        documentId: toSafeId<"legislationDocument">(
          "00000000-0000-4000-8000-000000000003",
        ),
        language: "cs",
        anchorId: "s1",
        citedAnchorId: "s1",
        wordingOnDay: { status: "undated" },
        headings: [],
        heading: null,
        blocks: [
          {
            id: "block-1",
            anchorId: "s1",
            text: "Wording of section one",
          },
        ],
      } satisfies Awaited<
        ReturnType<
          NonNullable<ReturnType<typeof provisionPreviewOptions>["queryFn"]>
        >
      >;
      return Response.json(preview);
    },
    { preconnect: originalFetch.preconnect },
  );

  mount([civilProvision({ workEli })], true);
  const chip = screen.getByRole("button", { name: /§ 1/u });
  expect(requests).toBe(0);

  chip.focus();
  expect(await screen.findByText(messages.errors.actionFailed)).toBeTruthy();
  expect(requests).toBe(1);

  fireEvent.click(screen.getByRole("button", { name: messages.common.retry }));
  expect(await screen.findByText("Wording of section one")).toBeTruthy();
  expect(requests).toBe(2);
  const statuteLink = screen.getByRole("link", {
    name: messages.common.openInStella,
  });
  expect(statuteLink.getAttribute("href")).toContain(
    "/law/cze/statutes/40-1964-sb",
  );
  expect(statuteLink.getAttribute("href")).toContain("#s1");
});

test("a provision of an ended act is read on the act's last day in force", async () => {
  const requests: URL[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      requests.push(
        new URL(input instanceof Request ? input.url : String(input)),
      );
      throw new Error("preview unavailable");
    },
    { preconnect: originalFetch.preconnect },
  );
  mount([civilProvision({ workEli })], true, "2014-01-01");
  screen.getByRole("button", { name: /§ 1/u }).focus();
  await waitFor(() =>
    expect(
      requests.map(({ searchParams }) => searchParams.get("asOf")),
    ).toEqual(["2013-12-31"]),
  );
});

test("EU provisions open EUR-Lex without resolving hosted text", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests += 1;
      return Response.json([]);
    },
    { preconnect: originalFetch.preconnect },
  );
  mount([
    provision({
      jurisdiction: "EU",
      workCollection: "EU",
      workIdentifier: "32016R0679",
      workEli: "http://data.europa.eu/eli/reg/2016/679/oj",
      workNumber: 679,
      workYear: 2016,
      anchor: "art_6-par_1-pt_a",
      unit: "article",
      section: 6,
      sectionSuffix: null,
      subsection: "1",
      letter: "a",
      sentenceText: "Article 6(1)(a) of Regulation (EU) 2016/679 applies.",
    }),
  ]);
  screen.getByRole("button", { name: /6.*1.*a/u }).focus();
  const link = await screen.findByRole("link", {
    name: messages.inspector.external.openOriginal,
  });
  expect(link.getAttribute("href")).toBe(
    "https://eur-lex.europa.eu/legal-content/AUTO/?uri=CELEX:32016R0679#art_6",
  );
  expect(link.getAttribute("target")).toBe("_blank");
  expect(requests).toBe(0);
});

test("invalid EU identities keep the cited reference visible without a source link", async () => {
  for (const workIdentifier of ["32016R0000", "39999R0679"]) {
    const view = mount([
      provision({
        jurisdiction: "EU",
        workCollection: "EU",
        workIdentifier,
        workEli: null,
        anchor: "art_6",
        unit: "article",
        section: 6,
        sectionSuffix: null,
        subsection: null,
        sentenceText: "Article 6 applies.",
      }),
    ]);
    const reference = screen.getByRole("button", { name: "Art. 6" });
    expect(reference.textContent).toContain("6");
    reference.focus();
    await screen.findByText("Article 6 applies.");
    expect(screen.queryByRole("link")).toBeNull();
    view.unmount();
  }
});

test("the peek of a cited provision says what its act's text lacks", async () => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        anchorId: "s1",
        blocks: [{ id: "b1", anchorId: "s1", text: "First rule." }],
        citedAnchorId: null,
        country: "CZE",
        documentId: toSafeId<"legislationDocument">(
          "00000000-0000-4000-8000-000000000003",
        ),
        heading: null,
        headings: [],
        language: "cs",
        otherGaps: [{ kind: "most-of-act", anchorId: "act" }],
        url: null,
        wordingOnDay: { status: "undated" },
      } satisfies NonNullable<
        Awaited<
          ReturnType<
            NonNullable<ReturnType<typeof provisionPreviewOptions>["queryFn"]>
          >
        >
      >),
    { preconnect: originalFetch.preconnect },
  );
  mount([civilProvision({ workEli })], true);
  screen.getByRole("button", { name: /§ 1/u }).focus();
  await screen.findByText("First rule.");
  expect(screen.getByText(messages.statutes.textGap.mostOfAct)).toBeTruthy();
});
