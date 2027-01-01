import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { docxReviewMarkupToSearchText } from "@/api/lib/docx-review-markup";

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
  test.each([
    {
      name: "marks with who made them and when",
      markup:
        'Pay <review-delete author="Author A" initials="AA" date="2026-05-07">ten</review-delete><review-insert author="Author B" initials="AB" date="2026-05-08">twelve</review-insert> instalments <review-comment author="Reviewer" initials="RV" date="2026-05-09" status="open" thread="root">confirm tax gross-up</review-comment>.',
      searchText: "Pay ten twelve instalments confirm tax gross-up.",
    },
    {
      name: "a mark between words with punctuation inside",
      markup:
        "Section 1.2 references U.S.A. rules <review-comment>check v3.4.5</review-comment> .",
      searchText: "Section 1.2 references U.S.A. rules check v3.4.5.",
    },
    {
      name: "a comment inside an insertion",
      markup:
        '<review-insert><review-comment author="Reviewer">check point comment</review-comment>inserted text</review-insert>',
      searchText: "check point comment inserted text",
    },
    {
      name: "an insertion inside an insertion",
      markup:
        "<review-insert>outer <review-insert>inner</review-insert> tail</review-insert>",
      searchText: "outer inner tail",
    },
    {
      name: "escaped tags that are words of the document",
      markup:
        "<review-insert>&lt;/review-insert>&lt;review-delete>current clause&lt;/review-delete></review-insert>",
      searchText:
        "</review-insert><review-delete>current clause</review-delete>",
    },
    {
      name: "an escaped tag that never closes",
      markup: "<review-insert>safe &lt;review-insert dangling</review-insert>",
      searchText: "safe <review-insert dangling",
    },
    {
      name: "a word that only looks like a tag",
      markup: "<review-insert>safe <review-inserted> token</review-insert>",
      searchText: "safe <review-inserted> token",
    },
    {
      name: "ordinary angle brackets and ampersands",
      markup: "<review-insert>AT&T covenant: 5 < 10 > 3</review-insert>",
      searchText: "AT&T covenant: 5 < 10 > 3",
    },
  ])("reads the words of $name", ({ markup, searchText }) => {
    expect(docxReviewMarkupToSearchText(markup)).toBe(searchText);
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
