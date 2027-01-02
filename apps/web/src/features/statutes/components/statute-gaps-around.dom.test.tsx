import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { HeadingBlock } from "@stll/legal-ast/document-ast";
import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import type { TextGapKind } from "@stll/legal-ast/inline";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { amendmentsNotTracked } from "@/__fixtures__/statute-amendments";
import { fixtureWordingCheck } from "@/__fixtures__/wording-check";
import { listedStatuteVersion } from "@/features/case-law/queries/cited-statute.fixture";
import type { PublicStatute } from "@/features/statutes/queries/statutes";
import { STATUTE_COMPARE_SHOW } from "@/features/statutes/statute-compare-search";
import type { StatuteCompareShow } from "@/features/statutes/statute-compare-search";
import { toSafeId } from "@/lib/safe-id";
import type { ProvisionInVersion } from "@/lib/statutes/provision-preview";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { act, cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { useWebReaderTextScale } =
  await import("@/components/legal-reader/use-web-reader-text-scale");
const { statuteOptions } = await import("@/features/statutes/queries/statutes");
const { provisionInVersionOptions } =
  await import("@/lib/statutes/provision-preview");
const { ProvisionWording } = await import("./provision-wording");
const { StatuteCompareView } = await import("./statute-compare-view");
const en = (await import("@/i18n/langs/en.json")).default;

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => unregisterDomEnvironment());

const OLDER_ID = toSafeId<"legislationDocument">(
  "00000000-0000-4000-8000-000000000001",
);
const NEWER_ID = toSafeId<"legislationDocument">(
  "00000000-0000-4000-8000-000000000002",
);
const STATUS_DAY = "2026-12-01";
const PROVISION = "par_2";

/** A block as the API serves it: a field it lacks is not there. */
type ServedBlock = NonNullable<PublicStatute["documentAst"]>["blocks"][number];

const heading = (
  anchorId: string,
  level: HeadingBlock["level"],
): ServedBlock => ({
  id: anchorId,
  anchorId,
  type: "heading",
  level,
  inlines: [{ type: "text", text: anchorId }],
  plainText: anchorId,
});
const paragraph = (anchorId: string, text: string): ServedBlock => ({
  id: anchorId,
  anchorId,
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
});
const mark = (kind: TextGapKind): ServedBlock => ({
  id: "mark",
  anchorId: "mark",
  type: "paragraph",
  inlines: [
    { type: "gap", kind, children: [{ type: "text", text: OBJECT_SIGN }] },
  ],
  plainText: OBJECT_SIGN,
});
const ACT = [heading("par_1", 2), paragraph("par_1-odst_1", "First rule.")];
const ACT_WITH_PROVISION = [
  ...ACT,
  heading(PROVISION, 2),
  paragraph("par_2-odst_1", "Second rule."),
];

const OLDER_WINDOW = {
  versionValidFrom: "2025-01-01",
  versionValidTo: "2026-01-01",
};
const windowOf = (id: typeof OLDER_ID) =>
  id === OLDER_ID
    ? OLDER_WINDOW
    : { versionValidFrom: "2026-01-01", versionValidTo: null };

const statute = (
  id: typeof OLDER_ID,
  blocks: readonly ServedBlock[],
): PublicStatute => ({
  ...windowOf(id),
  wordingCheck: fixtureWordingCheck(
    {
      expressionKind: "consolidation",
      windowDisposition: "effective",
      ...windowOf(id),
    },
    null,
  ),
  expressionKind: "consolidation",
  windowDisposition: "effective",
  windowDispositionBasis: null,
  allowsDerivedAi: true,
  citedBy: { status: "counting" },
  country: "CZE",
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
    blocks: [...blocks],
  },
  documentType: "act",
  documentUrl: "https://acts.example.gov/998",
  documentWindow: WHOLE_DOCUMENT_WINDOW,
  effectiveDate: "2025-01-01",
  eli: "/eli/cz/sb/2024/998",
  fulltext: null,
  id,
  language: "cs",
  pendingChanges: amendmentsNotTracked(),
  sections: null,
  slug: "998-2024-sb",
  sourceUrl: null,
  claimCutoff: null,
  status: "current",
  statusDay: STATUS_DAY,
  title: "998/2024 Sb.",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const versions = [NEWER_ID, OLDER_ID].map((id) =>
  listedStatuteVersion({
    ...windowOf(id),
    id,
    country: "CZE",
    eli: "/eli/cz/sb/2024/998",
    language: "cs",
    slug: "998-2024-sb",
    title: "998/2024 Sb.",
  }),
);

type Compared = {
  /** The newer version, on screen. */
  newer: readonly ServedBlock[];
  older: { act: readonly ServedBlock[] } | { provision: ProvisionInVersion };
  show?: StatuteCompareShow;
};

const Compare = ({ newer, older, show }: Compared) => {
  const textScale = useWebReaderTextScale();
  return (
    <StatuteCompareView
      compare={OLDER_WINDOW.versionValidFrom}
      onNavigate={() => undefined}
      onOpenVersion={() => undefined}
      onScreen={statute(NEWER_ID, newer)}
      onScreenBlocks={newer}
      provision={"provision" in older ? PROVISION : undefined}
      show={show ?? STATUTE_COMPARE_SHOW.changed}
      textScale={textScale}
      versions={versions}
    />
  );
};

const client = () =>
  new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
    },
  });

const draw = (queries: InstanceType<typeof QueryClient>, ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={queries}>
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <WebReaderPresentationProvider>{ui}</WebReaderPresentationProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

const compare = (compared: Compared) => {
  const queries = client();
  if ("act" in compared.older) {
    queries.setQueryData(
      statuteOptions(OLDER_ID).queryKey,
      statute(OLDER_ID, compared.older.act),
    );
  } else {
    queries.setQueryData(
      provisionInVersionOptions({
        anchor: PROVISION,
        day: STATUS_DAY,
        documentId: OLDER_ID,
      }).queryKey,
      compared.older.provision,
    );
  }
  return draw(queries, <Compare {...compared} />);
};

const linesAbove = (view: ReturnType<typeof render>) =>
  [...view.container.querySelectorAll('[data-slot="gap-around"]')].map(
    (line) => line.textContent,
  );

const MOST_OF_ACT = en.statutes.textGap.mostOfAct;

const read = (gaps: { kind: TextGapKind; anchorId: string }[]) =>
  ({
    type: "wording",
    wording: {
      anchorId: PROVISION,
      blocks: [
        { id: "par_2-odst_1", anchorId: "par_2-odst_1", text: "Second rule." },
      ],
      citedAnchorId: null,
      country: "CZE",
      documentId: OLDER_ID,
      heading: {
        id: PROVISION,
        anchorId: PROVISION,
        level: 2,
        text: PROVISION,
      },
      headings: [],
      language: "cs",
      otherGaps: gaps,
      url: null,
      wordingOnDay: { status: "undated" },
    },
  }) as const satisfies ProvisionInVersion;

describe("a comparison with a version that lacks most of its act", () => {
  const gaps = [{ kind: "most-of-act", anchorId: "mark" }] as const;

  test("never says of a provision it does not print that it was not there", () => {
    const older = compare({
      newer: ACT_WITH_PROVISION,
      older: { provision: { type: "unknown", gaps } },
    });
    expect(older.container.textContent).toContain("Second rule.");
    expect(older.container.textContent).toContain(
      en.statutes.compareProvisionUnknown,
    );
    expect(older.queryByText(en.statutes.compareAddedLater)).toBeNull();
    expect(linesAbove(older)).toEqual([MOST_OF_ACT]);
    older.unmount();

    const newer = compare({
      newer: [mark("most-of-act"), ...ACT],
      older: { provision: read([]) },
    });
    expect(newer.container.textContent).toContain(
      en.statutes.compareProvisionUnknown,
    );
    expect(newer.queryByText(en.statutes.compareNoLongerPresent)).toBeNull();
    expect(linesAbove(newer)).toEqual([MOST_OF_ACT]);
    newer.unmount();

    const neither = compare({
      newer: ACT,
      older: { provision: { type: "unknown", gaps } },
    });
    expect(neither.queryByText(en.statutes.compareProvisionNeither)).toBeNull();
    expect(linesAbove(neither)).toEqual([MOST_OF_ACT]);
  });

  test("still says it where both versions are whole", () => {
    const view = compare({
      newer: ACT_WITH_PROVISION,
      older: { provision: { type: "absent", gaps: [] } },
    });
    expect(view.queryByText(en.statutes.compareAddedLater)).not.toBeNull();
    expect(linesAbove(view)).toEqual([]);
  });

  test("says what is missing above a provision both versions print", () => {
    const view = compare({
      newer: ACT_WITH_PROVISION,
      older: { provision: read([...gaps]) },
    });
    expect(linesAbove(view)).toEqual([MOST_OF_ACT]);
  });

  test.each(Object.values(STATUTE_COMPARE_SHOW))(
    "says it above the whole act, showing %s",
    (show) => {
      const marked = [mark("most-of-act"), ...ACT];
      const view = compare({ newer: marked, older: { act: marked }, show });
      // One line above each version's column.
      expect(linesAbove(view)).toEqual([MOST_OF_ACT, MOST_OF_ACT]);
    },
  );
});

test("a provision unfolded from its history says what is missing around it", () => {
  const queries = client();
  queries.setQueryData(
    statuteOptions(NEWER_ID).queryKey,
    statute(NEWER_ID, [mark("most-of-act"), ...ACT_WITH_PROVISION]),
  );
  const view = draw(
    queries,
    <ProvisionWording
      anchorId={PROVISION}
      documentId={NEWER_ID}
      highlightAnchorId={undefined}
      wording={{ type: "on_day", day: STATUS_DAY }}
    />,
  );
  expect(view.container.textContent).toContain("Second rule.");
  expect(linesAbove(view)).toEqual([MOST_OF_ACT]);
});
