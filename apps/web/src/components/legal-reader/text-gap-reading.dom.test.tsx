import { renderToStaticMarkup } from "react-dom/server";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block, HeadingBlock } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, OBJECT_SIGN } from "@stll/legal-ast/inline";
import { E_SBIRKA_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import { textGapInline } from "@stll/legal-ast/text-gap";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  buildReaderFindIndex,
  findReaderMatches,
} from "@/components/inspector/reader-find-index";
import { cleanSelectionText } from "@/components/legal-reader/annotations/reader-copy-text.logic";
import { selectionAnchorsFrom } from "@/components/legal-reader/annotations/selection-anchor";
import { readerBreadcrumbPaths } from "@/components/legal-reader/reader-breadcrumb-paths";
import { StatuteSearchSnippet } from "@/features/statutes/components/statute-search-results";

GlobalRegistrator.register({ url: "http://self-hosted.example.test/reader" });
const { annotationTextAnchors } =
  await import("@stll/decision-reader/annotation-anchors");
const { BlockRenderer } =
  await import("@stll/decision-reader/document-ast-text");
const { outlineFromHeadings } =
  await import("@stll/decision-reader/reader-outline");
const { ReaderPresentationProvider } =
  await import("@stll/decision-reader/reader-adapters");
const { SourceLinkPolicyProvider } =
  await import("@stll/decision-reader/source-link-policy");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { useWebReaderMessages } = await import("./web-reader-messages");
const messages = (await import("@/i18n/langs/en.json")).default;

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});
afterAll(async () => await unregisterDomEnvironment());

const ACT = "https://acts.example.gov/2012/evidence";
const BEFORE = "The fee is ";
const AFTER = " crowns a day.";
const MARKED = {
  type: "paragraph",
  id: "p1",
  anchorId: "par_1-odst_1",
  inlines: [
    { type: "text", text: BEFORE },
    textGapInline({ kind: "picture" }),
    { type: "text", text: AFTER },
  ],
  plainText: `${BEFORE}${OBJECT_SIGN}${AFTER}`,
} as const satisfies Block;

const Reader = ({ block }: { block: Block }) => {
  const webMessages = useWebReaderMessages();
  return (
    <ReaderPresentationProvider adapters={{ messages: webMessages }}>
      <SourceLinkPolicyProvider urls={[ACT]}>
        <BlockRenderer
          activeMatchIndex={-1}
          block={block}
          rangesByPieceId={{}}
          statuteAnchors={E_SBIRKA_ANCHORS}
          variant="statute"
        />
      </SourceLinkPolicyProvider>
    </ReaderPresentationProvider>
  );
};

const renderAct = (block: Block = MARKED) => {
  const root = document.createElement("article");
  // safe-html: React renderToStaticMarkup escapes the fixture text.
  root.innerHTML = renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <Reader block={block} />
      </FormattingProvider>
    </IntlProvider>,
  );
  document.body.append(root);
  return root;
};

const textNode = (root: HTMLElement, text: string): Text => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node instanceof Text && node.data === text) {
      return node;
    }
  }
  throw new TypeError(`No text node reads ${text}`);
};

/** The act's words from `start` before the gap to `end` after it. */
const selectAcross = (root: HTMLElement) => {
  const range = document.createRange();
  range.setStart(textNode(root, BEFORE), BEFORE.indexOf("fee"));
  range.setEnd(textNode(root, AFTER), " crowns".length);
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return { range, selection };
};

test("the page says in the text's own line that a picture is missing, and links to the official text", () => {
  const root = renderAct();
  expect(root.textContent).toContain(messages.statutes.textGap.picture);
  const link = root.querySelector(`a[href="${ACT}"]`);
  expect(link?.textContent).toBe(messages.statutes.textGap.openOfficialText);
});

test.each([
  ["missing-in-source", messages.statutes.textGap.missingInSource],
  ["missing-in-source-part", messages.statutes.textGap.missingInSourcePart],
  ["most-of-act", messages.statutes.textGap.mostOfAct],
] as const)("the page says %s before the words behind it", (kind, sentence) => {
  const text = renderAct({
    ...MARKED,
    inlines: [textGapInline({ kind }), { type: "text", text: AFTER }],
    plainText: `${OBJECT_SIGN}${AFTER}`,
  }).textContent;
  expect(text.indexOf(sentence)).toBeGreaterThan(-1);
  expect(text.indexOf(AFTER)).toBeGreaterThan(text.indexOf(sentence));
});

test("a selection across the gap is the act's own words at the act's own offsets", () => {
  const root = renderAct();
  const { selection } = selectAcross(root);
  if (selection === null) {
    throw new TypeError("Missing DOM selection");
  }
  const quote = `fee is ${OBJECT_SIGN} crowns`;
  const [piece] = readerAnchorPiecesOf(MARKED);
  const [span, ...others] = selectionAnchorsFrom(selection, root);

  expect(others).toEqual([]);
  expect(span).toMatchObject({
    blockAnchorId: MARKED.anchorId,
    quote,
    startOffset: MARKED.plainText.indexOf(quote),
    endOffset: MARKED.plainText.indexOf(quote) + quote.length,
  });
  expect(piece?.text.slice(span?.startOffset, span?.endOffset)).toBe(quote);
});

test("a copied passage shows where words are missing instead of joining the two sides", () => {
  const { range } = selectAcross(renderAct());
  expect(cleanSelectionText(range)).toBe("fee is […] crowns");
});

test("a copy that starts inside the notice drawn for a gap still shows the gap", () => {
  const root = renderAct();
  const { range } = selectAcross(root);
  const notice = root.querySelector(
    "[data-reader-gap] [data-reader-chrome]",
  )?.lastChild;
  if (notice === null || notice === undefined) {
    throw new Error("The gap draws no notice");
  }
  range.setStart(notice, 0);
  expect(cleanSelectionText(range)).toBe("[…] crowns");
  range.setEndAfter(notice);
  expect(cleanSelectionText(range)).toBe("[…]");
});

test("find on the page matches no phrase across the gap", () => {
  const index = buildReaderFindIndex(renderAct());
  expect(findReaderMatches(index, "fee is")).toHaveLength(1);
  expect(findReaderMatches(index, "crowns a day")).toHaveLength(1);
  // No phrase, so the search falls back to each word alone.
  expect(
    findReaderMatches(index, "is crowns").map(({ end, start }) => end - start),
  ).toEqual(["is".length, "crowns".length]);
});

const renderBlock = (block: Block, variant: "case-law" | "statute") => {
  const View = () => {
    const webMessages = useWebReaderMessages();
    return (
      <ReaderPresentationProvider adapters={{ messages: webMessages }}>
        <SourceLinkPolicyProvider urls={[ACT]}>
          {variant === "statute" ? (
            <BlockRenderer
              activeMatchIndex={-1}
              block={block}
              rangesByPieceId={{}}
              statuteAnchors={E_SBIRKA_ANCHORS}
              variant="statute"
            />
          ) : (
            <BlockRenderer
              activeMatchIndex={-1}
              block={block}
              rangesByPieceId={{}}
              variant="case-law"
            />
          )}
        </SourceLinkPolicyProvider>
      </ReaderPresentationProvider>
    );
  };
  const root = document.createElement("article");
  // safe-html: React renderToStaticMarkup escapes the fixture text.
  root.innerHTML = renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <View />
      </FormattingProvider>
    </IntlProvider>,
  );
  document.body.append(root);
  return root;
};

test.each([
  {
    name: "image inline",
    heading: {
      type: "heading",
      id: "h-img",
      anchorId: "par_1",
      level: 3,
      inlines: [{ type: "text", text: "§ 1 " }, IMAGE_PLACEHOLDER],
      plainText: `§ 1 ${OBJECT_SIGN}`,
    } satisfies HeadingBlock,
    paragraph: {
      type: "paragraph",
      id: "p-img",
      anchorId: "par_1-odst_1",
      inlines: [
        { type: "text", text: BEFORE },
        IMAGE_PLACEHOLDER,
        { type: "text", text: AFTER },
      ],
      plainText: `${BEFORE}${OBJECT_SIGN}${AFTER}`,
    } satisfies Block,
  },
  {
    name: "literal sign",
    heading: {
      type: "heading",
      id: "h-lit",
      anchorId: "par_1",
      level: 3,
      inlines: [{ type: "text", text: `§ 1 ${OBJECT_SIGN}` }],
      plainText: `§ 1 ${OBJECT_SIGN}`,
    } satisfies HeadingBlock,
    paragraph: {
      type: "paragraph",
      id: "p-lit",
      anchorId: "par_1-odst_1",
      inlines: [{ type: "text", text: `${BEFORE}${OBJECT_SIGN}${AFTER}` }],
      plainText: `${BEFORE}${OBJECT_SIGN}${AFTER}`,
    } satisfies Block,
  },
])(
  "gapless statute with $name leaves outline, breadcrumbs, copy and snippets unchanged",
  ({ heading, paragraph }) => {
    const [item] = outlineFromHeadings([heading, paragraph]);
    expect(item?.label).toBe(`§ 1 ${OBJECT_SIGN}`);

    const { headings, paths } = readerBreadcrumbPaths(
      [heading, paragraph],
      "law",
    );
    expect(headings.at(0)?.title).toBe(`§ 1 ${OBJECT_SIGN}`);
    expect(paths.get(paragraph.anchorId)?.at(0)?.title).toBe(
      `§ 1 ${OBJECT_SIGN}`,
    );

    const root = renderBlock(paragraph, "statute");
    const range = document.createRange();
    range.selectNodeContents(root);
    expect(cleanSelectionText(range)).toBe(`${BEFORE}${OBJECT_SIGN}${AFTER}`);

    const snippetMarkup = renderToStaticMarkup(
      <StatuteSearchSnippet headline={`fee ${OBJECT_SIGN} <mark>day</mark>`} />,
    );
    expect(snippetMarkup).toContain(OBJECT_SIGN);
    expect(snippetMarkup).not.toContain("[…]");
  },
);

test("decision with a sign leaves outline, copy and answer quote title unchanged", () => {
  const decisionHeading: HeadingBlock = {
    type: "heading",
    id: "dh-1",
    anchorId: "h-1",
    level: 1,
    inlines: [{ type: "text", text: `Reasoning ${OBJECT_SIGN}` }],
    plainText: `Reasoning ${OBJECT_SIGN}`,
  };
  const decisionParagraph: Block = {
    type: "paragraph",
    id: "dp-1",
    anchorId: "p-1",
    inlines: [{ type: "text", text: `Quoted ${OBJECT_SIGN} words.` }],
    plainText: `Quoted ${OBJECT_SIGN} words.`,
  };

  const [item] = outlineFromHeadings([decisionHeading, decisionParagraph]);
  expect(item?.label).toBe(`Reasoning ${OBJECT_SIGN}`);

  const root = renderBlock(decisionParagraph, "case-law");
  const range = document.createRange();
  range.selectNodeContents(root);
  expect(cleanSelectionText(range)).toBe(`Quoted ${OBJECT_SIGN} words.`);

  const quote = `Quoted ${OBJECT_SIGN} words.`;
  const anchors = annotationTextAnchors(
    [
      {
        id: "a1",
        blockAnchorId: "p-1",
        kind: "highlight",
        color: "yellow",
        style: "highlight",
        startOffset: 0,
        endOffset: quote.length,
        quote,
        activationLabel: "Open answer",
      },
    ],
    quote,
  );
  const markup = renderToStaticMarkup(
    <>
      {anchors.map((anchor) => (
        <span key={anchor.key}>
          {anchor.render(quote, { isRangeStart: true })}
        </span>
      ))}
    </>,
  );
  expect(markup).toContain(OBJECT_SIGN);
  expect(markup).not.toContain("[…]");
});
