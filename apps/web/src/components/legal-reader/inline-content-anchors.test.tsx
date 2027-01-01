import { describe, expect, test } from "bun:test";

import { InlineContent } from "@stll/decision-reader/document-ast-text";
import type { TextAnchor } from "@stll/decision-reader/document-ast-text";
import type { ReaderSearchMatchRange } from "@stll/decision-reader/reader-search";
import { SourceLinkPolicyProvider } from "@stll/decision-reader/source-link-policy";
import type { Inline } from "@stll/legal-ast/document-ast";

import { renderReaderFixture as renderToStaticMarkup } from "../../../../../packages/decision-reader/tests/reader-adapters";

/**
 * A source document's own hyperlinks render only for the publisher that
 * served it, so every case below that expects a link names the host it is
 * exercising; see `source-link-policy.tsx`.
 */
const publishedAt = (urls: readonly string[], node: React.ReactNode) => (
  <SourceLinkPolicyProvider urls={urls}>{node}</SourceLinkPolicyProvider>
);

const inlines: Inline[] = [
  { text: "srov. ", type: "text" },
  { children: [{ text: "nález I. ÚS 2447/13", type: "text" }], type: "bold" },
  { text: " a dále.", type: "text" },
];
const plainText = "srov. nález I. ÚS 2447/13 a dále.";

const anchor: TextAnchor = {
  end: plainText.indexOf("I. ÚS") + "I. ÚS 2447/13".length,
  key: "c1",
  render: (children) => <a href="/cited">{children}</a>,
  start: plainText.indexOf("I. ÚS"),
};

const render = ({
  activeMatchIndex = 0,
  anchors,
  ranges,
}: {
  activeMatchIndex?: number;
  anchors: TextAnchor[];
  ranges: ReaderSearchMatchRange[];
}) =>
  renderToStaticMarkup(
    <InlineContent
      activeMatchIndex={activeMatchIndex}
      storedBlock={undefined}
      anchors={anchors}
      inlines={inlines}
      pieceId="p"
      ranges={ranges}
    />,
  );

/** The text a reader sees: markup parsed, not pattern-stripped. */
const visibleText = async (html: string): Promise<string> => {
  let text = "";
  await new HTMLRewriter()
    .onDocument({
      text(chunk) {
        text += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  return text;
};

describe("InlineContent anchors", () => {
  test("wraps the anchored span and nothing else, across nested inlines", () => {
    const html = render({ anchors: [anchor], ranges: [] });

    expect(html).toBe(
      'srov. <strong class="font-[650]">nález <a href="/cited">I. ÚS 2447/13</a></strong> a dále.',
    );
  });

  test("a search match crossing the anchor boundary is split, both halves keep the index", async () => {
    // "nález I." spans the anchor start.
    const start = plainText.indexOf("nález");
    const end = plainText.indexOf("I.") + 2;
    const html = render({
      anchors: [anchor],
      ranges: [{ end, matchIndex: 0, start, type: "search" }],
    });

    const marks = html.match(/<mark[^>]*data-reader-match-index="0"[^>]*>/gu);
    expect(marks).toHaveLength(2);
    expect(html).toContain('<a href="/cited"><mark');
    // Visible text is untouched by either wrapping.
    expect(await visibleText(html)).toBe(plainText);
  });

  test("a citation inside a source link keeps the source link only", () => {
    const linked: Inline[] = [
      { text: "srov. ", type: "text" },
      {
        children: [{ text: "nález I. ÚS 2447/13", type: "text" }],
        href: "https://example.test/source",
        type: "link",
      },
    ];
    const text = "srov. nález I. ÚS 2447/13";
    const start = text.indexOf("I. ÚS");
    const html = renderToStaticMarkup(
      publishedAt(
        ["https://example.test/source"],
        <InlineContent
          activeMatchIndex={-1}
          storedBlock={undefined}
          anchors={[
            {
              end: start + "I. ÚS 2447/13".length,
              key: "cited",
              render: (children) => <a href="/cited">{children}</a>,
              start,
            },
          ]}
          inlines={linked}
          pieceId="p"
          ranges={[]}
        />,
      ),
    );

    expect(html).toContain('href="https://example.test/source"');
    expect(html).not.toContain('href="/cited"');
    expect(html.match(/<a /gu)).toHaveLength(1);
  });

  test("without anchors the output is the plain highlight", () => {
    const plain = render({ anchors: [], ranges: [] });
    expect(plain).toBe(
      'srov. <strong class="font-[650]">nález I. ÚS 2447/13</strong> a dále.',
    );

    const start = plainText.indexOf("nález");
    const marked = render({
      anchors: [],
      ranges: [
        { end: start + "nález".length, matchIndex: 0, start, type: "search" },
      ],
    });
    expect(
      marked.match(/<mark[^>]*data-reader-match-index="0"[^>]*>/gu),
    ).toHaveLength(1);
    expect(marked).toContain("nález</mark>");
  });
});

const renderInlines = (
  nodes: Inline[],
  publisherUrls: readonly string[] = [],
) =>
  renderToStaticMarkup(
    publishedAt(
      publisherUrls,
      <InlineContent
        activeMatchIndex={-1}
        storedBlock={undefined}
        inlines={nodes}
        pieceId="p"
        ranges={[]}
      />,
    ),
  );

describe("InlineContent kinds", () => {
  test("turns a bare external URL into a distinguished safe link", () => {
    const html = renderInlines(
      [
        {
          text: "Data jsou na http://example.test/report/1). Další text.",
          type: "text",
        },
      ],
      ["http://example.test/report/1"],
    );

    expect(html).toContain(
      'href="http://example.test/report/1" rel="noopener noreferrer" target="_blank"',
    );
    expect(html).toContain("text-primary");
    expect(html).toContain("</a>). Další text.");
  });

  test("does not nest an automatic URL inside an existing source link", () => {
    const html = renderInlines(
      [
        {
          children: [{ text: "https://example.test/report", type: "text" }],
          href: "https://example.test/report",
          type: "link",
        },
      ],
      ["https://example.test/report"],
    );

    expect(html.match(/<a /gu)).toHaveLength(1);
  });

  test("emphasis kinds render as the elements the source printed", () => {
    expect(
      renderInlines([
        { children: [{ text: "3", type: "text" }], type: "superscript" },
        { children: [{ text: "2", type: "text" }], type: "subscript" },
        { children: [{ text: "not", type: "text" }], type: "underline" },
      ]),
    ).toBe('<sup>3</sup><sub>2</sub><u class="underline-offset-2">not</u>');
  });

  test("a citation carries its printed reference for the citator to read", async () => {
    const html = renderInlines([
      {
        children: [{ text: "the earlier case", type: "text" }],
        cite: "Rep. 2019, 412",
        type: "citation",
      },
    ]);

    expect(html).toContain('data-cite="Rep. 2019, 412"');
    expect(html).not.toContain("<a ");
    // The reference is metadata beside the words, never words of its own.
    expect(await visibleText(html)).toBe("the earlier case");
  });

  test("a linked citation renders as a link and still carries the reference", () => {
    const html = renderInlines(
      [
        {
          children: [{ text: "the earlier case", type: "text" }],
          cite: "Rep. 2019, 412",
          href: "https://reports.test/2019/412",
          type: "citation",
        },
      ],
      ["https://reports.test/2019/412"],
    );

    expect(html).toContain('href="https://reports.test/2019/412"');
    expect(html).toContain('data-cite="Rep. 2019, 412"');
  });

  test("a citation whose link is unusable still renders its words", async () => {
    const html = renderInlines([
      {
        children: [{ text: "the earlier case", type: "text" }],
        cite: "Rep. 2019, 412",
        href: "data:text/html,<p>x</p>",
        type: "citation",
      },
    ]);

    expect(html).not.toContain("<a ");
    expect(html).not.toContain("data:text/html");
    expect(await visibleText(html)).toBe("the earlier case");
  });

  test("a page anchor with no usable scan link is not an anchor", () => {
    expect(
      renderInlines([{ label: "495", type: "page-anchor" }]),
    ).not.toContain("<a ");
  });
});
