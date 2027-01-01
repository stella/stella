import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { amendmentsNotTracked } from "@/__fixtures__/statute-amendments";
import { fixtureWordingCheck } from "@/__fixtures__/wording-check";
import type {
  PublicStatute,
  PublicStatuteVersion,
} from "@/features/statutes/queries/statutes";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { act, cleanup, render, within } = await import("@testing-library/react");
const { onlineManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { statuteOptions, statuteVersionsOptions } =
  await import("@/features/statutes/queries/statutes");
const { createProvisionViewTab } =
  await import("@/features/statutes/provision-inspector.logic");
const { STATUTE_VIEW } =
  await import("@/features/statutes/statute-inspector.logic");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { ProvisionInspectorView } = await import("./provision-inspector-view");
const { StatuteInspectorView } = await import("./statute-inspector-view");
const en = (await import("@/i18n/langs/en.json")).default;

const originalOnline = onlineManager.isOnline();
afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  onlineManager.setOnline(originalOnline);
  await unregisterDomEnvironment();
});

const ANCHOR = "par_240";
const DOCUMENT_ID = toSafeId<"legislationDocument">(
  "00000000-0000-4000-8000-000000000001",
);
const DECISION = {
  court: "Supreme Court",
  caseNumber: "1 C 11/2020",
  appliedDocumentId: DOCUMENT_ID,
};

type Wording = Pick<
  PublicStatute,
  | "claimCutoff"
  | "expressionKind"
  | "status"
  | "versionValidFrom"
  | "windowDisposition"
  | "windowDispositionBasis"
>;

const CONSOLIDATION = {
  claimCutoff: null,
  expressionKind: "consolidation",
  status: "historical",
  versionValidFrom: "2015-01-01",
  windowDisposition: "effective",
  windowDispositionBasis: null,
} as const satisfies Wording;
const NEVER_IN_FORCE = {
  ...CONSOLIDATION,
  windowDisposition: "never-in-force",
  windowDispositionBasis: "publisher-flag",
} as const satisfies Wording;
const PROMULGATED = {
  ...CONSOLIDATION,
  expressionKind: "promulgated",
  status: "unknown",
} as const satisfies Wording;
const PROMULGATED_UNDATED = {
  ...PROMULGATED,
  versionValidFrom: null,
} as const satisfies Wording;

const work = (wording: Wording) =>
  ({
    ...wording,
    country: "CZE",
    documentType: "act",
    documentUrl: null,
    effectiveDate: null,
    eli: "/eli/cz/sb/2015/998",
    id: DOCUMENT_ID,
    language: "cs",
    slug: "998-2015-sb-synthetic-procedure-act",
    sourceUrl: null,
    statusDay: "2026-12-01",
    title: "998/2015 Sb., Synthetic procedure act",
    versionValidTo: null,
    wordingCheck: fixtureWordingCheck(
      { ...wording, versionValidTo: null },
      null,
    ),
  }) satisfies Partial<PublicStatute>;

const statuteFixture = (wording: Wording): PublicStatute => ({
  ...work(wording),
  allowsDerivedAi: true,
  citedBy: { status: "counting" },
  createdAt: "2026-01-01T00:00:00.000Z",
  documentAst: {
    version: 1,
    source: {
      system: "synthetic",
      documentId: "act",
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      ecli: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      {
        id: "h240",
        anchorId: ANCHOR,
        type: "heading",
        level: 2,
        inlines: [{ type: "text", text: "§ 240" }],
        plainText: "§ 240",
      },
    ],
  },
  documentWindow: WHOLE_DOCUMENT_WINDOW,
  fulltext: null,
  pendingChanges: amendmentsNotTracked(),
  sections: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const versionFixture = (wording: Wording): PublicStatuteVersion => ({
  ...work(wording),
  amendedBy: amendmentsNotTracked(),
  changes: null,
  isDefault: true,
});

/** The reading column of a panel: everything above the text and the text. */
const renderColumn = async (panel: ReactElement, wording: Wording) => {
  // Only the act and its versions are known; every other read stays pending.
  onlineManager.setOnline(false);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const statute = statuteFixture(wording);
  client.setQueryData(statuteOptions(DOCUMENT_ID).queryKey, statute);
  client.setQueryData(statuteVersionsOptions(DOCUMENT_ID).queryKey, [
    versionFixture(wording),
  ]);
  const appRouter = router.createRouter({
    routeTree: router.createRootRoute({ component: () => panel }),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  const { container } = await act(async () =>
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <WebReaderPresentationProvider>
              <router.RouterProvider router={appRouter} />
            </WebReaderPresentationProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    ),
  );
  const column = container.querySelector<HTMLElement>(
    '[data-slot="reader-document-column"]',
  );
  if (column === null) {
    return panic("The panel drew no reading column");
  }
  expect(column.textContent).toContain("§ 240");
  return column;
};

const noop = () => undefined;

const renderProvision = async (
  wording: Wording,
  decisionContext?: typeof DECISION,
) =>
  await renderColumn(
    <ProvisionInspectorView
      onClose={noop}
      onMoveToMain={noop}
      tab={createProvisionViewTab({
        anchorId: ANCHOR,
        decisionContext,
        documentId: DOCUMENT_ID,
        eli: "/eli/cz/sb/2015/998",
        jurisdiction: "CZE",
        provisionLabel: "§ 240",
        statuteTitle: "Synthetic procedure act",
        versionCount: 1,
        wording: { type: "on_day", day: "2026-06-01" },
        versionValidFrom: wording.versionValidFrom,
      })}
    />,
    wording,
  );

const renderStatute = async (wording: Wording) =>
  await renderColumn(
    <StatuteInspectorView
      onClose={noop}
      onMoveToMain={noop}
      tab={{
        id: `${STATUTE_VIEW}:${DOCUMENT_ID}`,
        label: "Synthetic procedure act",
        payload: {
          country: "CZE",
          documentId: DOCUMENT_ID,
          eli: "/eli/cz/sb/2015/998",
          slug: "998-2015-sb-synthetic-procedure-act",
          statuteTitle: "Synthetic procedure act",
          versionValidFrom: wording.versionValidFrom,
        },
      }}
    />,
    wording,
  );

const PANELS = [
  { panel: "the statute panel", open: renderStatute },
  { panel: "the provision panel", open: renderProvision },
  {
    panel: "the provision panel opened from a decision",
    open: async (wording: Wording) => await renderProvision(wording, DECISION),
  },
] as const;

const PROMULGATED_ROWS = [
  { row: "a dated", wording: PROMULGATED },
  { row: "an undated", wording: PROMULGATED_UNDATED },
] as const;

describe.each(PANELS)("$panel", ({ open }) => {
  test.each(PROMULGATED_ROWS)(
    "warns once over $row promulgated text, naming no date",
    async ({ wording }) => {
      const column = await open(wording);
      const notes = within(column)
        .queryAllByRole("note")
        .map((element) => element.textContent);

      expect(notes).toHaveLength(1);
      const note = notes.at(0);
      expect(note).toContain("Original wording as published.");
      expect(note).toContain("does not show later amendments or repeal");
      expect(note).toContain("may differ from the law in force");
      // The window may open on the first day in force instead.
      expect(note).not.toMatch(/\d/u);
    },
  );

  test.each([CONSOLIDATION, NEVER_IN_FORCE])(
    "carries no notice over a consolidation whose window is $windowDisposition",
    async (wording) => {
      const column = await open(wording);

      expect(within(column).queryByRole("note")).toBeNull();
    },
  );
});

test.each(PANELS.slice(0, 2))(
  "$panel shows a consolidation that never applied as it shows any other",
  async ({ open }) => {
    const applied = (await open(CONSOLIDATION)).textContent;
    await act(async () => cleanup());

    expect((await open(NEVER_IN_FORCE)).textContent).toBe(applied);
  },
);

test("a decision's version keeps its attribution and status beside the notice", async () => {
  for (const [wording, status] of [
    [PROMULGATED, en.statutes.expression.promulgated],
    [NEVER_IN_FORCE, en.statutes.status.neverInForce],
  ] as const) {
    const column = await renderProvision(wording, DECISION);

    expect(column.textContent).toContain(
      `Version applied in ${DECISION.court} ${DECISION.caseNumber}`,
    );
    expect(column.textContent).toContain(status);
    await act(async () => cleanup());
  }
});

test.each(["2026-05-31", "2026-06-01", "2026-06-02"])(
  "the inspector qualifies today's status for a wording stated until %s",
  async (claimCutoff) => {
    const column = await renderProvision(
      { ...CONSOLIDATION, claimCutoff, status: "current" },
      DECISION,
    );
    const label =
      claimCutoff <= "2026-06-01"
        ? en.statutes.status.unknown
        : en.statutes.status.current;
    expect(column.textContent).toContain(label);
    expect(
      within(document.body).getByRole("img", { name: label }),
    ).toBeDefined();
  },
);
