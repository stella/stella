import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import type { AnnotationAnchorSource } from "@stll/decision-reader/annotation-anchors";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import { E_SBIRKA_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";

import {
  type ReaderAnnotation,
  readerAnnotationsOptions,
} from "@/components/legal-reader/annotations/reader-annotations-query";
import { WebReaderPresentationProvider } from "@/components/legal-reader/web-reader-presentation";
import { AnnotatedStatuteText } from "@/features/statutes/components/annotated-statute-text";
import { StatuteText } from "@/features/statutes/components/statute-text";
import { citingDecisionKeys } from "@/features/statutes/queries/citing-decisions";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import { toSafeId } from "@/lib/safe-id";

// A statute is cited by provision, so `/law/<country>/statutes/<id>#<anchorId>`
// is the address of a paragraph. The link only resolves if the renderer puts
// that anchor on the element as an `id`, offset below the sticky top bar.

const renderWithIntl = (children: ReactNode) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <WebReaderPresentationProvider>
          {children}
        </WebReaderPresentationProvider>
      </FormattingProvider>
    </IntlProvider>,
  );

const inlineText = (text: string) => [{ type: "text" as const, text }];

const DOCUMENT_ID = "0198f4c1-2b3d-7a41-9c88-4a1c0e2f5d6b";
const CITATION_WORK = {
  eli: "/eli/cz/sb/2012/89",
  jurisdiction: "CZE",
};
const STATUTE_TITLE = "Občanský zákoník";

const blocks = [
  // The publisher states a division's designation and its title as two
  // lines of one heading, joined by a line break.
  {
    type: "heading",
    id: "b-0",
    anchorId: "cast-prvni",
    level: 1,
    inlines: [
      { type: "text", text: "ČÁST PRVNÍ" },
      { type: "line-break" },
      { type: "text", text: "OBECNÁ ČÁST" },
    ],
    plainText: "ČÁST PRVNÍ\nOBECNÁ ČÁST",
  },
  {
    type: "heading",
    id: "b-1",
    anchorId: "hlava-i",
    level: 4,
    inlines: inlineText("Title I"),
    plainText: "Title I",
  },
  {
    type: "heading",
    id: "b-1a",
    anchorId: "zastoupeni",
    level: 5,
    inlines: inlineText("Representation by a household member"),
    plainText: "Representation by a household member",
  },
  {
    type: "heading",
    id: "b-1b",
    anchorId: "paragraf-47",
    level: 6,
    inlines: inlineText("§ 47"),
    plainText: "§ 47",
  },
  {
    type: "paragraph",
    id: "b-2",
    anchorId: "paragraf-1",
    inlines: inlineText("Everyone has the capacity to have rights."),
    plainText: "Everyone has the capacity to have rights.",
  },
  {
    type: "table",
    id: "b-3",
    anchorId: "priloha-1",
    rows: [
      [
        { inlines: inlineText("Rate"), plainText: "Rate" },
        { inlines: inlineText("21 %"), plainText: "21 %" },
      ],
    ],
    plainText: "Rate 21 %",
  },
] satisfies Block[];

const NO_ANNOTATIONS: readonly AnnotationAnchorSource[] = [];

const renderStatute = (
  overrides: Partial<ComponentProps<typeof StatuteText>> = {},
) =>
  renderWithIntl(
    <StatuteText
      annotationAnchors={NO_ANNOTATIONS}
      blocks={blocks}
      citationWork={null}
      documentId={DOCUMENT_ID}
      fulltext={null}
      language="cs"
      masthead={null}
      provisionCitationCounts={new Map()}
      statuteAnchors={E_SBIRKA_ANCHORS}
      statuteTitle={STATUTE_TITLE}
      versionCount={1}
      versionValidFrom="2024-01-01"
      {...overrides}
    />,
  );

test("the act's text runs the way its own language does", () => {
  expect(renderStatute()).toContain('dir="ltr" lang="cs"');
  expect(renderStatute({ language: "ar" })).toContain('dir="rtl" lang="ar"');
});

/** A section heading as a publisher states it: its lines, in their order. */
const sectionHeading = (anchorId: string, lines: string[]) =>
  ({
    anchorId,
    id: anchorId,
    inlines: lines.flatMap((line, index) =>
      index === 0
        ? [{ text: line, type: "text" as const }]
        : [
            { type: "line-break" as const },
            { text: line, type: "text" as const },
          ],
    ),
    level: 5,
    plainText: lines.join("\n"),
    type: "heading",
  }) satisfies Block;

/** The designation line of a fixture section, whichever line states it. */
const designationOf = (section: { plainText: string }): string => {
  const designation = section.plainText
    .split("\n")
    .find((line) => line.startsWith("§"));

  if (designation === undefined) {
    throw new Error(`fixture states no designation: ${section.plainText}`);
  }

  return designation;
};

/** The fixture headings that are citable units; every other one is a container. */
const PROVISION_HEADINGS = new Set(["§ 47"]);

/**
 * The row that opens a section: the designation, and the details action that
 * hangs off it. The size the designation is set in is read out rather than
 * spelled out, so the reader's text scale can restate it without the test
 * losing sight of the row.
 */
const DESIGNATION_ROW =
  /<span class="(?<size>[^"]*)">(?<designation>[^<]*)<\/span><span class="[^"]*"><span class="[^"]*"><button [^>]*?aria-label="(?<action>[^"]*)"/u;

const designationRowOf = (markup: string, anchorId: string) => {
  const opening = markup.indexOf(`id="${anchorId}"`);
  const heading = markup.slice(opening, markup.indexOf("</h", opening));
  const row = DESIGNATION_ROW.exec(heading)?.groups;

  if (row === undefined) {
    throw new Error(`section ${anchorId} states no designation row`);
  }

  return row;
};

/** The action's own accessible name, derived from the message it renders. */
const detailsActionFor = (provision: string) =>
  messages.statutes.provisionDetailsFor.replace("{provision}", () => provision);

describe("StatuteText", () => {
  test("every block carries its anchor id and the anchor scroll offset", () => {
    const markup = renderStatute();

    for (const block of blocks) {
      expect(markup).toContain(`id="${block.anchorId}"`);
    }

    expect(
      markup.split("scroll-mt-[var(--reader-anchor-offset)]"),
    ).toHaveLength(blocks.length + 1);
  });

  test("heading depth reaches the DOM as the matching heading element", () => {
    const markup = renderStatute();

    expect(markup).toContain("<h1 class");
    expect(markup).toContain("<h4 class");
  });

  test("a heading's two lines stay one block, split by a break", () => {
    const markup = renderStatute();

    // One block, two lines: the designation and the title it names. Run
    // together on one line the title stops reading as what ČÁST PRVNÍ is,
    // so the break the parser states has to survive into the DOM.
    expect(markup).toContain("ČÁST PRVNÍ<br/>OBECNÁ ČÁST");
  });

  test("structural headings are centred", () => {
    const markup = renderStatute();

    // A statute is read by its containers, and the publisher centres every
    // one of them — a section designation left-aligned at body size reads
    // as an aside rather than as the provision it opens.
    for (const tag of ["h1", "h4"]) {
      const opening = markup.slice(markup.indexOf(`<${tag} class="`));
      expect(opening.slice(0, opening.indexOf(">"))).toContain("text-center");
    }
  });

  test("a provision keeps its action beside the designation and its title below", () => {
    const provision = sectionHeading("par-1", [
      "§ 1",
      "Introductory provisions",
    ]);
    const markup = renderStatute({
      blocks: [provision],
      citationWork: CITATION_WORK,
      provisionCitationCounts: new Map([[provision.anchorId, 2]]),
    });

    const designationIndex = markup.indexOf("§ 1");
    const actionIndex = markup.indexOf(detailsActionFor("§ 1"));
    const titleIndex = markup.indexOf("Introductory provisions");

    expect(designationIndex).toBeGreaterThan(-1);
    expect(actionIndex).toBeGreaterThan(designationIndex);
    expect(titleIndex).toBeGreaterThan(actionIndex);
    expect(markup).toContain("text-foreground");
    expect(markup).toContain("h-8");
    expect(markup).toContain("2 decisions");
  });

  test("a section states its designation the same way whichever line the title is on", () => {
    // The three orders a publisher states a section in. The unit is the same
    // in all three, so the row that opens it has to be too.
    const sections = [
      sectionHeading("par-54", ["§ 54"]),
      sectionHeading("par-55", ["§ 55", "Legal capacity"]),
      sectionHeading("par-56", ["Limits on legal capacity", "§ 56"]),
    ];
    const markup = renderStatute({
      blocks: sections,
      citationWork: CITATION_WORK,
    });

    // One row: the designation, the action beside it, at one size for all
    // three orders. A designation that changed size or lost its action when
    // the title moved would state the same unit two different ways.
    const sizes = sections.map((section) => {
      const designation = designationOf(section);
      const row = designationRowOf(markup, section.anchorId);

      expect(row["designation"]).toBe(designation);
      expect(row["action"]).toBe(detailsActionFor(designation));

      return row["size"];
    });

    expect(new Set(sizes).size).toBe(1);
  });

  test("a title the publisher printed above the designation stays above it", () => {
    const markup = renderStatute({
      blocks: [sectionHeading("par-56", ["Limits on legal capacity", "§ 56"])],
      citationWork: CITATION_WORK,
    });

    expect(markup.indexOf("Limits on legal capacity")).toBeLessThan(
      markup.indexOf("§ 56"),
    );
  });

  test("every block offers exactly one permalink to its own anchor", () => {
    const markup = renderStatute();

    // A statute is cited by provision, so every block is an address. One
    // link per block: two would make the same provision two targets.
    for (const block of blocks) {
      expect(markup.split(`href="#${block.anchorId}"`)).toHaveLength(2);
      expect(markup).toContain(`data-anchor="${block.anchorId}"`);
    }
  });

  test("draws a mark on the block whose anchor it was stored against", () => {
    // The mark is stored against the block's stable anchor, which is what the
    // reader selects and deep-links by; the renderer lays anchors by the
    // block's render id. Nothing but this test notices when the two stop
    // being translated into each other: the highlight simply never appears.
    const marked = blocks.find((block) => block.type === "paragraph");
    if (marked === undefined) {
      throw new Error("The statute fixture has no paragraph to mark");
    }
    expect(marked.anchorId).not.toBe(marked.id);

    const markup = renderStatute({
      annotationAnchors: [
        {
          blockAnchorId: marked.anchorId,
          color: "yellow",
          endOffset: 4,
          id: "019b0121-9dd7-7000-8000-0000000000aa",
          kind: "highlight",
          quote: readerAnchorPiecesOf(marked).at(0)?.text.slice(0, 4) ?? "",
          startOffset: 0,
          style: "highlight",
        },
      ],
    });

    expect(markup).toContain(
      'data-annotation-id="019b0121-9dd7-7000-8000-0000000000aa"',
    );
  });

  test("anchors every table cell so a mark in one belongs to the cell", () => {
    const table = blocks.find((block) => block.type === "table");
    if (table === undefined) {
      throw new Error("The statute fixture has no table to mark");
    }
    const cellPieceId = `table:${table.id}:0:1`;
    const markup = renderStatute({
      annotationAnchors: [
        {
          blockAnchorId: cellPieceId,
          color: "yellow",
          endOffset: 4,
          id: "019b0121-9dd7-7000-8000-0000000000bb",
          kind: "highlight",
          quote:
            readerAnchorPiecesOf(table)
              .find((piece) => piece.anchorId === cellPieceId)
              ?.text.slice(0, 4) ?? "",
          startOffset: 0,
          style: "highlight",
        },
      ],
    });

    // The cell carries its own anchor, so a selection inside it is stored
    // against the cell's offsets rather than against the whole table's text.
    expect(markup).toContain(`data-anchor="${cellPieceId}"`);
    const cell = markup.slice(markup.indexOf(`data-anchor="${cellPieceId}"`));
    expect(cell.slice(0, cell.indexOf("</td>"))).toContain(
      'data-annotation-id="019b0121-9dd7-7000-8000-0000000000bb"',
    );
  });

  test("falls back to the plain text when the document has no parsed blocks", () => {
    const markup = renderStatute({
      blocks: [],
      fulltext: "First paragraph.\n\nSecond paragraph.",
    });

    expect(markup).toContain("First paragraph.");
    expect(markup).toContain("Second paragraph.");
  });

  test("leaves flat fulltext fallback unchanged when there are no parsed blocks", () => {
    const markup = renderStatute({
      blocks: [],
      fulltext: `First ${OBJECT_SIGN} paragraph.`,
    });

    expect(markup).not.toContain('data-reader-gap=""');
    expect(markup).not.toContain(messages.statutes.textGap.other);
    expect(markup).toContain(`First ${OBJECT_SIGN} paragraph.`);
  });

  test("says so when neither a parsed document nor plain text exists", () => {
    const markup = renderStatute({ blocks: [] });

    expect(markup).toContain(messages.statutes.emptyDocument);
  });

  test("opens the inspector on the provisions, and only on those", () => {
    const markup = renderStatute({ citationWork: CITATION_WORK });

    // The fixture states four headings and only one of them (`§ 47`) opens a
    // provision; a container heading is not a citable unit.
    expect(blocks.filter((block) => block.type === "heading")).toHaveLength(4);
    expect(markup.split(detailsActionFor("§ 47"))).toHaveLength(2);

    // Derived from the fixture, not hand-listed: a heading added later is
    // covered without anyone remembering to extend this.
    for (const heading of blocks.filter((block) => block.type === "heading")) {
      if (PROVISION_HEADINGS.has(heading.plainText)) {
        continue;
      }

      expect(markup).not.toContain(detailsActionFor(heading.plainText));
    }
  });

  test("offers no provision tab while the document states no identifier", () => {
    // The tab is keyed by the work's own identifier, so without one there is
    // nothing to open and no incoming citations to file.
    expect(renderStatute()).not.toContain(detailsActionFor("§ 47"));
  });

  test("asks for nothing until a reader opens a provision", () => {
    const queryClient = new QueryClient();

    renderWithIntl(
      <QueryClientProvider client={queryClient}>
        <FormattingProvider locale="en" timeZone="UTC">
          <StatuteText
            annotationAnchors={NO_ANNOTATIONS}
            blocks={blocks}
            citationWork={CITATION_WORK}
            documentId={DOCUMENT_ID}
            fulltext={null}
            language="cs"
            masthead={null}
            provisionCitationCounts={new Map()}
            statuteAnchors={E_SBIRKA_ANCHORS}
            statuteTitle={STATUTE_TITLE}
            versionCount={3}
            versionValidFrom="2024-01-01"
          />
        </FormattingProvider>
      </QueryClientProvider>,
    );

    // A consolidated code renders thousands of provisions: a read per
    // provision at mount would be one request per heading on the page. The
    // reads live in the tab now, so the reader mounts none of them.
    expect(
      queryClient.getQueryCache().find({
        queryKey: citingDecisionKeys.forProvision({
          anchor: "paragraf-47",
          eli: CITATION_WORK.eli,
          jurisdiction: CITATION_WORK.jurisdiction,
        }),
      }),
    ).toBeUndefined();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });
});

test("a mark with context goes to the notice when its passage is gone", () => {
  const user = {
    activeOrganizationId: "firm",
    email: "reader@example.test",
    id: "reader",
    image: null,
    name: "Reader",
    preferredName: null,
    timezoneId: "UTC",
    wordEditShortcut: null,
  };
  const quote = "48 Stat. 891";
  const quotePrefix = "(Sec. 10;  ";
  const mark = {
    id: toSafeId<"legalReaderAnnotation">(
      "019b0121-9dd7-7000-8000-0000000000aa",
    ),
    groupId: null,
    authorId: user.id,
    authorName: user.name,
    authorImage: null,
    mine: true,
    body: null,
    color: "yellow",
    style: "highlight",
    kind: "highlight",
    visibility: "private",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    blockAnchorId: "fulltext:0",
    quote,
    quotePrefix,
    quoteSuffix: "; 15 U.S.C. 78j)",
    startOffset: quotePrefix.length,
    endOffset: quotePrefix.length + quote.length,
  } as const satisfies ReaderAnnotation;
  const client = new QueryClient();
  client.setQueryData(
    readerAnnotationsOptions({
      activeOrganizationId: user.activeOrganizationId,
      userId: user.id,
      targetType: "statute",
      targetId: DOCUMENT_ID,
    }).queryKey,
    [mark],
  );
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const render = (text: Block[], fulltext: string | null) =>
    renderWithIntl(
      <QueryClientProvider client={client}>
        <RouterContextProvider router={router}>
          <AuthenticatedUserProvider user={user}>
            <AnnotatedStatuteText
              blocks={text}
              citationWork={null}
              country="USA"
              documentId={DOCUMENT_ID}
              documentType={null}
              eli="/title-17/section-240.10b-5"
              fulltext={fulltext}
              language="en"
              masthead={null}
              officialTitle="Employment of manipulative and deceptive devices"
              provisionCitationCounts={new Map()}
              scrollContainerRef={{ current: null }}
              statuteTitle="Rule 10b-5"
              versionCount={1}
              versionValidFrom="2024-01-01"
            />
          </AuthenticatedUserProvider>
        </RouterContextProvider>
      </QueryClientProvider>,
    );
  const authority = {
    type: "paragraph",
    role: "apparatus",
    anchorId: "authority",
    id: "authority",
    plainText: "(Sec. 10; 48 Stat. 891; 15 U.S.C. 78j)",
    inlines: inlineText("(Sec. 10; 48 Stat. 891; 15 U.S.C. 78j)"),
  } satisfies Block;
  const other = "Historical reference to 48 Stat. 891 in the prior rule.";
  const notice = "1 highlight or comment no longer matches the text";
  for (const markup of [
    render([], `${other}\n\n(Sec. 10;  48 Stat. 891; 15 U.S.C. 78j)`),
    render([authority], null),
  ]) {
    const drawn = [
      ...markup.matchAll(/data-annotation-id="([^"]+)"[^>]*>([^<]*)</gu),
    ];
    expect(drawn.map(([, id, words]) => [id, words])).toEqual([
      [mark.id, quote],
    ]);
    expect(markup).not.toContain(notice);
  }
  const removed = render([], other);
  expect(removed).toContain(notice);
  expect(removed).not.toContain("data-annotation-id");
});
