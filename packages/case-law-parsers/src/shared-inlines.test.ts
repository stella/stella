import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  ASPOSE_SPACER_GAP,
  inlinesToPlainText,
  normalizeInlines,
  walkInlines,
  type WalkInlinesOptions,
} from "@stll/case-law-parsers/shared-inlines";
import { load } from "@stll/html";
import type { Inline } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";
import { stripInlinePrefix } from "@stll/legal-ast/inline-line";
import { textGapInline } from "@stll/legal-ast/text-gap";

const walk = (
  html: string,
  options?: Partial<WalkInlinesOptions>,
): Inline[] => {
  const $ = load(html);
  return walkInlines($, $("body"), {
    scripts: {
      sup: "unwrap-output-unchanged",
      sub: "unwrap-output-unchanged",
    },
    ...options,
  });
};

describe("walkInlines", () => {
  test("builds an inline tree from formatting tags", () => {
    const inlines = walk(
      "foo <b>bar</b> <i>baz</i><br><a href='https://x.test'>link</a>",
    );
    expect(inlines).toEqual([
      { type: "text", text: "foo " },
      { type: "bold", children: [{ type: "text", text: "bar" }] },
      { type: "text", text: " " },
      { type: "italic", children: [{ type: "text", text: "baz" }] },
      { type: "line-break" },
      {
        type: "link",
        href: "https://x.test",
        children: [{ type: "text", text: "link" }],
      },
    ]);
  });

  test("reads <sup> as a superscript only when the publisher opts in", () => {
    const html = "art. 398<sup>9</sup> k.p.c.";

    expect(
      walk(html, {
        scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
      }),
    ).toEqual([
      { type: "text", text: "art. 398" },
      { type: "superscript", children: [{ type: "text", text: "9" }] },
      { type: "text", text: " k.p.c." },
    ]);
    const unwrapped = walk(html);
    expect(unwrapped.every(({ type }) => type === "text")).toBe(true);
    expect(inlinesToPlainText(unwrapped)).toBe("art. 3989 k.p.c.");
  });

  test("merges adjacent text separated by a skipped/empty node", () => {
    expect(walk("a<span></span>b")).toEqual([{ type: "text", text: "ab" }]);
  });

  test("unwraps presentational wrappers, keeping unwrapped siblings separate", () => {
    // Text spliced in via unwrap (push(...children)) is not coalesced at
    // the seam; only direct adjacent text children merge.
    expect(walk("<span>x</span><font>y</font>")).toEqual([
      { type: "text", text: "x" },
      { type: "text", text: "y" },
    ]);
  });

  test("sanitizeHref drops unsafe links to their text", () => {
    const options: WalkInlinesOptions = {
      scripts: {
        sup: "unwrap-output-unchanged",
        sub: "unwrap-output-unchanged",
      },
      sanitizeHref: (href) => (href.startsWith("https:") ? href : undefined),
    };
    expect(walk("<a href='javascript:alert(1)'>x</a>", options)).toEqual([
      { type: "text", text: "x" },
    ]);
    expect(walk("<a href='https://ok.test'>x</a>", options)).toEqual([
      {
        type: "link",
        href: "https://ok.test",
        children: [{ type: "text", text: "x" }],
      },
    ]);
  });

  test("parseImgAlt emits alt text only when enabled", () => {
    expect(walk("<img alt='Header'>", { parseImgAlt: true })).toEqual([
      { type: "text", text: "Header" },
    ]);
    expect(walk("<img alt='Header'>")).toEqual([]);
  });

  test("span declarations cascade before emphasis and spacer classification", () => {
    for (const style of [
      "FONT-WEIGHT : 650 ; FONT-STYLE : OBLIQUE",
      "font-weight:normal; font-weight:bold; font-style:normal; font-style:italic",
      "font-weight:bold ! IMPORTANT; font-weight:normal; font-style:italic!important; font-style:normal",
    ]) {
      expect(
        walk(`<span style="${style}">x</span>`, { parseSpanStyle: true }),
      ).toEqual([
        {
          type: "bold",
          children: [
            { type: "italic", children: [{ type: "text", text: "x" }] },
          ],
        },
      ]);
    }
    expect(
      walk(
        '<span style="font-weight:bold; font-weight:normal; font-style:italic; font-style:normal">x</span>',
        { parseSpanStyle: true },
      ),
    ).toEqual([{ type: "text", text: "x" }]);
    for (const style of [
      "-AW-IMPORT : SPACES",
      "DISPLAY : INLINE-BLOCK !important; display:block",
    ]) {
      expect(
        walk(`<span style="${style}"> </span>`, { parseSpanStyle: true }),
      ).toEqual([{ type: "text", text: ASPOSE_SPACER_GAP }]);
    }
    expect(
      walk('<span style="display:inline-block; display:block"> </span>', {
        parseSpanStyle: true,
      }),
    ).toEqual([{ type: "text", text: " " }]);
  });

  test("parseSpanStyle reads emphasis and turns spacer spans into a gap", () => {
    expect(
      walk("<span style='font-weight:bold'>x</span>", { parseSpanStyle: true }),
    ).toEqual([{ type: "bold", children: [{ type: "text", text: "x" }] }]);
    for (const spacer of [
      "<span style='-aw-import:spaces'>&nbsp;&nbsp;&nbsp;</span>",
      "<span style='-aw-import:ignore'>   </span>",
      "<span style='display:inline-block; width:36pt'></span>",
    ]) {
      expect(walk(spacer, { parseSpanStyle: true })).toEqual([
        { type: "text", text: ASPOSE_SPACER_GAP },
      ]);
    }
  });

  test("a spacer-styled span holding an image keeps the image's alt text", () => {
    const span =
      '<span style="display:inline flow-root"><img alt="Figure"></span>';
    expect(walk(span, { parseSpanStyle: true, parseImgAlt: true })).toEqual([
      { type: "text", text: "Figure" },
    ]);
    // Without alt text to read, the span is still the gap it lays out.
    expect(
      walk('<span style="display:inline-block"><img alt=" "></span>', {
        parseSpanStyle: true,
        parseImgAlt: true,
      }),
    ).toEqual([{ type: "text", text: ASPOSE_SPACER_GAP }]);
  });

  test("anonymization spans mark text and coalesce", () => {
    expect(walk("<span class='anon-block'>a<span></span>b</span>")).toEqual([
      { type: "text", text: "ab", anonymized: true },
    ]);
  });

  test("pageAnchor turns the elements it answers for into zero-width anchors", () => {
    const html =
      "Shrin<span class='page' data-page='114'>*114</span>ers <b>and</b>";
    const options: WalkInlinesOptions = {
      scripts: {
        sup: "unwrap-output-unchanged",
        sub: "unwrap-output-unchanged",
      },
      pageAnchor: (element) => {
        const label = element.attribs["data-page"];
        return label === undefined ? undefined : { type: "page-anchor", label };
      },
    };
    expect(walk(html, options)).toEqual([
      { type: "text", text: "Shrin" },
      { type: "page-anchor", label: "114" },
      { type: "text", text: "ers " },
      { type: "bold", children: [{ type: "text", text: "and" }] },
    ]);
    // Without the hook the same markup keeps its printed label as text, as
    // every existing parser reads it.
    expect(inlinesToPlainText(walk(html))).toBe("Shrin*114ers and");
  });

  test("page markers retain their boundary whitespace without separating split words", () => {
    for (const before of ["", " ", "\n", "\u00a0"]) {
      for (const after of ["", " ", "\n", "\u00a0"]) {
        const inlines = walk(`left<span>${before}*2${after}</span>right`, {
          pageAnchor: () => ({ type: "page-anchor", label: "2" }),
        });
        expect(inlinesToPlainText(inlines)).toBe(`left${before}${after}right`);
      }
    }
  });

  test("keeps the page boundary space in a recorded opinion heading", () => {
    const html = readFileSync(
      new URL(
        "../../../apps/api/src/handlers/case-law/ingestion/parsers/courtlistener/__fixtures__/html/heading-4696496-discussion-ii.html",
        import.meta.url,
      ),
      "utf-8",
    );
    const $ = load(html);
    const inlines = walkInlines($, $("h").first(), {
      scripts: {
        sup: "unwrap-output-unchanged",
        sub: "unwrap-output-unchanged",
      },
      pageAnchor: (element) =>
        element.attribs["number"] === "6"
          ? { type: "page-anchor", label: "6" }
          : undefined,
    });
    expect(inlines).toEqual([
      { type: "page-anchor", label: "6" },
      { type: "text", text: "  II. DISCUSSION" },
    ]);
  });

  test("non-anonymized and anonymized text do not merge together", () => {
    const inlines = walk("plain<span class='anon-block'>secret</span>");
    expect(inlines).toEqual([
      { type: "text", text: "plain" },
      { type: "text", text: "secret", anonymized: true },
    ]);
  });
});

describe("stripInlinePrefix", () => {
  test("strips a leading prefix and trims the first text node", () => {
    const inlines: Inline[] = [{ type: "text", text: "1. Hello" }];
    expect(stripInlinePrefix(inlines, 3)).toEqual([
      { type: "text", text: "Hello" },
    ]);
  });

  test("strips into a nested formatting node", () => {
    const inlines: Inline[] = [
      { type: "bold", children: [{ type: "text", text: "12" }] },
      { type: "text", text: "34" },
    ];
    expect(stripInlinePrefix(inlines, 1)).toEqual([
      { type: "bold", children: [{ type: "text", text: "2" }] },
      { type: "text", text: "34" },
    ]);
  });

  test("invariant: stripping N chars equals the plain text minus that prefix", () => {
    const inlines: Inline[] = [
      { type: "text", text: "Hello " },
      { type: "bold", children: [{ type: "text", text: "World" }] },
    ];
    const stripped = stripInlinePrefix(inlines, "Hello ".length);
    expect(inlinesToPlainText(stripped)).toBe("World");
  });

  test("preserves the anonymized flag when slicing a text node", () => {
    const inlines: Inline[] = [
      { type: "text", text: "1. Secret", anonymized: true },
    ];
    expect(stripInlinePrefix(inlines, 3)).toEqual([
      { type: "text", text: "Secret", anonymized: true },
    ]);
  });

  test("preserves the anonymized flag through the leading-whitespace trim", () => {
    const inlines: Inline[] = [
      { type: "text", text: "12 Secret", anonymized: true },
    ];
    expect(stripInlinePrefix(inlines, 2)).toEqual([
      { type: "text", text: "Secret", anonymized: true },
    ]);
  });
});

describe("publisher script positions", () => {
  test.each([
    ["10", "sup", "6", "superscript"],
    ["10", "sup", "-8", "superscript"],
    ["10", "sup", "−8", "superscript"],
    ["10", "sup", "–8", "superscript"],
    ["dne 1. ledna 2026", "sup", "3", "superscript"],
    ["předpisy", "sup", "2)", "superscript"],
    ["§ 5", "sup", "a", "superscript"],
    ["CO", "sub", "2", "subscript"],
  ] as const)("keeps %s<%s>%s", (prefix, tag, mark, type) => {
    const $ = load(`${prefix}<${tag}>${mark}</${tag}>`);
    expect(
      walkInlines($, $("body"), { scripts: { sup: "keep", sub: "keep" } }),
    ).toEqual([
      { type: "text", text: prefix },
      { type, children: [{ type: "text", text: mark }] },
    ]);
  });

  test("reads each table cell on its own", () => {
    const $ = load(
      "<table><tr><td>12</td><td><sup>222</sup>Rn</td></tr></table>",
    );
    const cells = $("td")
      .toArray()
      .map((cell) =>
        walkInlines($, $(cell), { scripts: { sup: "keep", sub: "keep" } }),
      );
    expect(cells.at(1)?.at(0)?.type).toBe("superscript");
  });
});

test("keeping a note call retains its raised mark inside the link", () => {
  const inlines = walk("2026<sup>3</sup>", {
    scripts: { sup: "keep", sub: "keep" },
    noteCall: () => "#note-3",
  });
  expect(inlines.at(1)).toEqual({
    type: "link",
    href: "#note-3",
    children: [
      { type: "superscript", children: [{ type: "text", text: "3" }] },
    ],
  });
});

describe("normalizeInlines", () => {
  test("preserves spaces at inline formatting boundaries where the source placed them", () => {
    const trailingItalic = normalizeInlines(
      walk("<i>Avena byzantina </i>K.Koch"),
    );
    expect(trailingItalic).toEqual([
      {
        type: "italic",
        children: [{ type: "text", text: "Avena byzantina " }],
      },
      { type: "text", text: "K.Koch" },
    ]);
    expect(inlinesToPlainText(trailingItalic)).toBe("Avena byzantina K.Koch");

    const leadingItalic = normalizeInlines(walk("<b>stop</b><i> word</i>end"));
    expect(leadingItalic).toEqual([
      { type: "bold", children: [{ type: "text", text: "stop" }] },
      { type: "italic", children: [{ type: "text", text: " word" }] },
      { type: "text", text: "end" },
    ]);
    expect(inlinesToPlainText(leadingItalic)).toBe("stop wordend");

    const linkBoundary = normalizeInlines(
      walk('<a href="https://example.test/ref">úmluvy </a>ze dne 6. dubna'),
    );
    expect(linkBoundary).toEqual([
      {
        type: "link",
        href: "https://example.test/ref",
        children: [{ type: "text", text: "úmluvy " }],
      },
      { type: "text", text: "ze dne 6. dubna" },
    ]);
    expect(inlinesToPlainText(linkBoundary)).toBe("úmluvy ze dne 6. dubna");
  });

  test("keeps a whitespace-only inline wrapper between words as one separating space", () => {
    const separated = normalizeInlines(walk("SCOb<b> </b>Průmyslové"));
    expect(separated).toEqual([
      { type: "text", text: "SCOb" },
      { type: "bold", children: [{ type: "text", text: " " }] },
      { type: "text", text: "Průmyslové" },
    ]);
    expect(inlinesToPlainText(separated)).toBe("SCOb Průmyslové");
  });

  test("collapses a run of spaces across edges into one space at its first site", () => {
    const acrossWrappers = normalizeInlines(walk("<b>foo  </b>  <i>  bar</i>"));
    expect(acrossWrappers).toEqual([
      { type: "bold", children: [{ type: "text", text: "foo " }] },
      { type: "italic", children: [{ type: "text", text: "bar" }] },
    ]);
    expect(inlinesToPlainText(acrossWrappers)).toBe("foo bar");

    const spaceOnlyThenLeading = normalizeInlines(
      walk("alpha<b>   </b><i>  beta</i>"),
    );
    expect(spaceOnlyThenLeading).toEqual([
      { type: "text", text: "alpha" },
      { type: "bold", children: [{ type: "text", text: " " }] },
      { type: "italic", children: [{ type: "text", text: "beta" }] },
    ]);
    expect(inlinesToPlainText(spaceOnlyThenLeading)).toBe("alpha beta");
  });

  test("trims only the outer ends of the whole run, descending into wrappers", () => {
    const outerSpaces = normalizeInlines(
      walk("  <b>  <i>  hello  </i>  </b>  "),
    );
    expect(outerSpaces).toEqual([
      {
        type: "bold",
        children: [
          { type: "italic", children: [{ type: "text", text: "hello" }] },
        ],
      },
    ]);

    const outerSpaceWrappers = normalizeInlines(
      walk("<b>  </b><i>hello</i><b>  </b>"),
    );
    expect(outerSpaceWrappers).toEqual([
      { type: "italic", children: [{ type: "text", text: "hello" }] },
    ]);

    expect(normalizeInlines(walk("<b>   </b><i>\n\t</i>"))).toEqual([]);
  });

  test("keeps explicit line breaks and trims spaces beside each break", () => {
    expect(
      normalizeInlines(walk("  <i>line one </i><br><b> line two</b>  ")),
    ).toEqual([
      { type: "italic", children: [{ type: "text", text: "line one" }] },
      { type: "line-break" },
      { type: "bold", children: [{ type: "text", text: "line two" }] },
    ]);

    expect(normalizeInlines(walk("   <br>   "))).toEqual([
      { type: "line-break" },
    ]);

    const breakInsideWrapper = normalizeInlines([
      { type: "text", text: "before " },
      {
        type: "bold",
        children: [{ type: "line-break" }, { type: "text", text: " after" }],
      },
    ]);
    expect(breakInsideWrapper).toEqual([
      { type: "text", text: "before" },
      {
        type: "bold",
        children: [{ type: "line-break" }, { type: "text", text: "after" }],
      },
    ]);
  });

  test("preserves page anchors, gaps, image placeholders, and anonymization boundaries", () => {
    const withAnchor = normalizeInlines([
      { type: "text", text: "  " },
      { type: "page-anchor", label: "5" },
      { type: "text", text: "  alpha " },
      { type: "page-anchor", label: "6" },
      { type: "text", text: "  beta  " },
      { type: "page-anchor", label: "7" },
      { type: "text", text: "  " },
    ]);
    expect(withAnchor).toEqual([
      { type: "page-anchor", label: "5" },
      { type: "text", text: "alpha " },
      { type: "page-anchor", label: "6" },
      { type: "text", text: "beta" },
      { type: "page-anchor", label: "7" },
    ]);

    const gap = textGapInline({ kind: "picture" });
    const withSpecials = normalizeInlines([
      { type: "text", text: "  " },
      IMAGE_PLACEHOLDER,
      { type: "text", text: "  " },
      gap,
      { type: "text", text: "  " },
    ]);
    expect(withSpecials).toEqual([
      IMAGE_PLACEHOLDER,
      { type: "text", text: " " },
      gap,
    ]);

    const anonymized = normalizeInlines([
      { type: "text", text: "foo " },
      { type: "text", text: " bar", anonymized: true },
      { type: "text", text: " baz", anonymized: true },
    ]);
    expect(anonymized).toEqual([
      { type: "text", text: "foo " },
      { type: "text", text: "bar baz", anonymized: true },
    ]);
  });
});
