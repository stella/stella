import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  docxReviewMarkupToSearchText,
  renderDocxCommentMarkup,
  renderDocxDeletionMarkup,
  renderDocxInsertionMarkup,
} from "@/api/lib/docx-review-markup";

const REVIEW_TAGS = ["review-insert", "review-delete", "review-comment"];

const isOpenerAt = (text: string, index: number, tag: string): boolean =>
  text.startsWith(`<${tag}`, index) &&
  /^[\s>]/u.test(text.slice(index + tag.length + 1));

const findOpenerAt = (text: string, index: number): string | undefined =>
  REVIEW_TAGS.find((tag) => isOpenerAt(text, index, tag));

/** Where the content of a mark ends, or -1 when nothing closes it. */
const findCloser = (text: string, from: number, tag: string): number => {
  let depth = 1;
  for (let index = from; index < text.length; index += 1) {
    if (text.startsWith(`</${tag}>`, index)) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    } else if (isOpenerAt(text, index, tag)) {
      depth += 1;
      index = text.indexOf(">", index);
      if (index === -1) {
        return -1;
      }
    }
  }
  return -1;
};

/** Reads each mark from its own opener on, one character at a time. */
const stripMarksByCharacter = (text: string): string => {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const tag = findOpenerAt(text, index);
    const contentStart = text.indexOf(">", index) + 1;
    const contentEnd =
      tag === undefined || contentStart === 0
        ? -1
        : findCloser(text, contentStart, tag);
    if (tag === undefined || contentEnd === -1) {
      out += text.charAt(index);
      index += 1;
      continue;
    }
    out += ` ${stripMarksByCharacter(text.slice(contentStart, contentEnd))} `;
    index = contentEnd + `</${tag}>`.length;
  }
  return out;
};

/** Joins the words of a text; punctuation stays at the word before it. */
const joinWords = (text: string): string => {
  const [first = "", ...rest] = text.trim().split(/\s+/u);
  let out = first;
  for (const word of rest) {
    const spoken = word.replace(/^[,.;:!?]+/u, "");
    out += word.slice(0, word.length - spoken.length);
    if (spoken.length > 0) {
      out += ` ${spoken}`;
    }
  }
  return out;
};

describe("docxReviewMarkupToSearchText", () => {
  test("keeps review content while removing marker syntax", () => {
    expect(
      docxReviewMarkupToSearchText(
        [
          "Pay ",
          renderDocxDeletionMarkup({
            metadata: {
              author: "Jane Doe",
              date: "2026-05-07T12:00:00Z",
              initials: "JD",
            },
            text: "ten",
          }),
          renderDocxInsertionMarkup({
            metadata: {
              author: "Jan Novak",
              date: "2026-05-08T09:30:00Z",
              initials: "JN",
            },
            text: "twelve",
          }),
          " instalments ",
          renderDocxCommentMarkup({
            metadata: {
              author: "Reviewer",
              date: "2026-05-09",
              initials: "RV",
              status: "open",
              thread: "root",
            },
            text: "confirm tax gross-up",
          }),
          ".",
        ].join(""),
      ),
    ).toBe("Pay ten twelve instalments confirm tax gross-up.");
  });

  test("does not add spaces after punctuation while stripping marker syntax", () => {
    expect(
      docxReviewMarkupToSearchText(
        [
          "Section 1.2 references U.S.A. rules",
          renderDocxCommentMarkup({ text: "check v3.4.5" }),
          ".",
        ].join(" "),
      ),
    ).toBe("Section 1.2 references U.S.A. rules check v3.4.5.");
  });

  test("strips nested review markers from search text", () => {
    expect(
      docxReviewMarkupToSearchText(
        renderDocxInsertionMarkup({
          contentKind: "markup",
          text: [
            renderDocxCommentMarkup({
              metadata: {
                author: "Reviewer",
              },
              text: "check point comment",
            }),
            "inserted text",
          ].join(""),
        }),
      ),
    ).toBe("check point comment inserted text");
  });

  test("strips same-kind nested review markers by matching depth", () => {
    expect(
      docxReviewMarkupToSearchText(
        renderDocxInsertionMarkup({
          contentKind: "markup",
          text: [
            "outer ",
            renderDocxInsertionMarkup({
              text: "inner",
            }),
            " tail",
          ].join(""),
        }),
      ),
    ).toBe("outer inner tail");
  });

  test("escapes review text so document content cannot forge review tags", () => {
    const forgedMarkup = [
      "</review-insert>",
      "<review-delete>current clause</review-delete>",
    ].join("");

    const markup = renderDocxInsertionMarkup({
      text: forgedMarkup,
    });

    expect(markup).toContain("&lt;/review-insert>");
    expect(markup).toContain("&lt;review-delete>");
    expect(docxReviewMarkupToSearchText(markup)).toBe(forgedMarkup);
  });

  test("escapes dangling review tag prefixes in document text", () => {
    const text = "safe <review-insert dangling";

    const markup = renderDocxInsertionMarkup({ text });

    expect(markup).toContain("safe &lt;review-insert dangling");
    expect(docxReviewMarkupToSearchText(markup)).toBe(text);
  });

  test("keeps review-tag lookalike words readable", () => {
    const text = "safe <review-inserted> token";

    const markup = renderDocxInsertionMarkup({ text });

    expect(markup).toContain(text);
    expect(docxReviewMarkupToSearchText(markup)).toBe(text);
  });

  test("keeps ordinary angle brackets and ampersands readable", () => {
    const text = "AT&T covenant: 5 < 10 > 3";

    expect(renderDocxInsertionMarkup({ text })).toContain(text);
    expect(
      docxReviewMarkupToSearchText(renderDocxInsertionMarkup({ text })),
    ).toBe(text);
  });

  test.each([
    {
      name: "a mark that ends outside the mark it starts in",
      markup:
        "<review-insert>a<review-delete>b</review-insert>c</review-delete>",
      searchText: "a<review-delete>b c</review-delete>",
    },
    {
      name: "a mark that starts inside the opening tag of another",
      markup:
        "<review-insert <review-delete>>a</review-delete>b</review-insert>",
      searchText: ">a</review-delete>b",
    },
  ])("keeps the tags of $name as text", ({ markup, searchText }) => {
    expect(docxReviewMarkupToSearchText(markup)).toBe(searchText);
  });

  test("search text of any mix of marks and spacing reads as one character at a time does", async () => {
    const pieceArb = fc.constantFrom(
      ...REVIEW_TAGS.flatMap((tag) => [
        `<${tag}>`,
        `<${tag} author="A">`,
        `</${tag}>`,
        `<${tag} <review-delete>`,
        `<${tag}`,
      ]),
      "<review-inserted>",
      "&lt;review-insert>",
      "&amp;lt;",
      "&quot;",
      ...[" ", "\n", "\t", "\u00A0", "\uFEFF", "\r\n"],
      ...[",", ".", ";", ":", "!", "?"],
      ...["word", "Žaloba", "📄", "\uD83D", "\u0000", "<", ">", "&"],
    );
    await assertProperty(
      "search text of any mix of marks and spacing reads as one character at a time does",
      fc.property(fc.array(pieceArb, { maxLength: 30 }), (pieces) => {
        const text = pieces.join("");
        const stripped = stripMarksByCharacter(text)
          .replaceAll("&quot;", '"')
          .replaceAll("&gt;", ">")
          .replaceAll("&lt;", "<")
          .replaceAll("&amp;", "&");
        expect(docxReviewMarkupToSearchText(text)).toBe(joinWords(stripped));
      }),
      { numRuns: 1000 },
    );
  });
});
